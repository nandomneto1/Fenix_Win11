#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <bcrypt.h>
#pragma comment(lib, "bcrypt.lib")
#include "vault.hpp"
#include "cloud_files.hpp"
#include "profile.hpp"
#include "json.hpp"
#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace brain {
namespace {
namespace fs = std::filesystem;
using json = nlohmann::json;
using std::string;
using namespace std::string_literals;
constexpr DWORD max_note_bytes = 32 * 1024 * 1024;
constexpr char bom[] = "\xef\xbb\xbf";
[[noreturn]] void fail(const string& what) { throw std::runtime_error(what); }
[[noreturn]] void fail_os(const string& what, DWORD e = GetLastError()) {
    fail(what + " (Windows error " + std::to_string(e) + ").");
}
struct Handle {
    HANDLE value = INVALID_HANDLE_VALUE;
    explicit Handle(HANDLE h) : value(h) {}
    Handle(const Handle&) = delete;
    ~Handle() { if (value != INVALID_HANDLE_VALUE && value) CloseHandle(value); }
    void close() { if (value != INVALID_HANDLE_VALUE) CloseHandle(value); value = INVALID_HANDLE_VALUE; }
};

string utf8(const std::wstring& w) {
    if (w.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.data(), int(w.size()), nullptr, 0, nullptr, nullptr);
    if (!n) fail("A file name could not be encoded as UTF-8.");
    string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.data(), int(w.size()), s.data(), n, nullptr, nullptr);
    return s;
}
std::wstring wide(const string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), int(s.size()), nullptr, 0);
    if (!n) fail("The note or path contains invalid UTF-8.");
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), int(s.size()), w.data(), n);
    return w;
}
string lower(string s) {
    bool ascii = true;
    for (unsigned char c : s) if (c >= 128) { ascii = false; break; }
    if (ascii) {
        for (char& c : s) if (c >= 'A' && c <= 'Z') c = char(c + 32);
        return s;
    }
    auto w = wide(s);
    int n = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, w.data(), int(w.size()), nullptr, 0, nullptr, nullptr, 0);
    if (!n) return s;
    std::wstring result(n, L'\0');
    LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, w.data(), int(w.size()), result.data(), n, nullptr, nullptr, 0);
    return utf8(result);
}
string trim(const string& s) {
    auto first = s.find_first_not_of(" \t\r\n");
    return first == string::npos ? string{} : s.substr(first, s.find_last_not_of(" \t\r\n") - first + 1);
}
string unquote(string s) {
    s = trim(s);
    if (s.size() >= 2 && (s.front() == '"' || s.front() == '\'') && s.back() == s.front())
        return s.substr(1, s.size() - 2);
    return s;
}
string file_string(const fs::path& p) { return utf8(p.generic_wstring()); }
fs::path native_relative(const string& s) {
    fs::path path(wide(s));
    return path.make_preferred();
}
bool note_path(const string& p) {
    auto dot = p.find_last_of('.');
    if (dot == string::npos) return false;
    auto ext = lower(p.substr(dot));
    return ext == ".md" || ext == ".markdown";
}
bool editable_path(const string& p) {
    string ext = lower(file_string(fs::path(wide(p)).extension()));
    return note_path(p) || ext == ".canvas" || ext == ".base";
}
bool excluded(const string& part) {
    auto s = lower(part);
    return s.empty() || s[0] == '.' || s == "graphify-out" || s == "node_modules" ||
           s == "$recycle.bin" || s == "system volume information";
}
bool reserved_name(const string& part) {
    auto s = lower(part.substr(0, part.find('.')));
    if (s == "con" || s == "prn" || s == "aux" || s == "nul" || s == "conin$" || s == "conout$") return true;
    bool prefix = s.starts_with("com") || s.starts_with("lpt");
    if (!prefix) return false;
    const auto suffix = s.substr(3);
    return (suffix.size() == 1 && suffix[0] >= '0' && suffix[0] <= '9') ||
           suffix == "\xc2\xb9" || suffix == "\xc2\xb2" || suffix == "\xc2\xb3";
}
string normalize_path(string s) {
    std::replace(s.begin(), s.end(), '\\', '/');
    if (s.empty() || s.front() == '/' || s.back() == '/' || s.find("//") != string::npos) fail("Use a relative vault path.");
    wide(s);
    std::istringstream in(s);
    for (string part; std::getline(in, part, '/');) {
        if (excluded(part) || part.back() == ' ' || part.back() == '.' || reserved_name(part) ||
            part.find_first_of("<>:\"|?*") != string::npos ||
            std::any_of(part.begin(),part.end(),[](unsigned char c){return c<32;}))
            fail("The file name contains a reserved character or folder.");
    }
    return s;
}
void check_component(const fs::path& path, bool must_exist) {
    DWORD a = GetFileAttributesW(path.c_str());
    if (a == INVALID_FILE_ATTRIBUTES) {
        DWORD e = GetLastError();
        if (!must_exist && (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND)) return;
        fail_os("Cannot access the vault path", e);
    }
    auto availability=storage::atPath(path,a);
    if (availability==storage::Availability::blocked) fail("This path crosses a link or cannot be inspected safely.");
    if (availability==storage::Availability::needsDownload) fail("This vault item is offline. Make it available on this device and retry.");
}
fs::path guarded_path(const fs::path& root, const string& relative, bool must_exist = false) {
    auto checked = normalize_path(relative);
    check_component(root, true);
    auto current = root;
    for (auto& part : fs::path(wide(checked))) {
        current /= part;
        check_component(current, must_exist);
    }
    return current;
}
struct ParentLocks {
    std::vector<std::unique_ptr<Handle>> held;
    ParentLocks(const fs::path& root,const fs::path& relative_parent,bool create) {
        auto lock=[&](const fs::path& p) {
            auto h=std::make_unique<Handle>(CreateFileW(p.c_str(),FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,
                    nullptr,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,nullptr));
            if(h->value==INVALID_HANDLE_VALUE) fail_os("Cannot open the parent folder");
            BY_HANDLE_FILE_INFORMATION info{};
            if(!GetFileInformationByHandle(h->value,&info)) fail_os("Cannot inspect the parent folder");
            if(!(info.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY) || storage::onHandle(h->value,info.dwFileAttributes)!=storage::Availability::local)
                fail("The parent folder is a link, an offline placeholder, or a regular file.");
            held.push_back(std::move(h));
        };
        fs::path p=root;lock(p);
        for(const auto& part:relative_parent) {
            p/=part;
            if(create && !CreateDirectoryW(p.c_str(),nullptr) && GetLastError()!=ERROR_ALREADY_EXISTS)
                fail_os("Cannot create the parent folder");
            lock(p);
        }
    }
};
string hash_bytes(const string& bytes) {
    static struct Algorithm {
        BCRYPT_ALG_HANDLE h = nullptr;
        Algorithm() { if (BCryptOpenAlgorithmProvider(&h,BCRYPT_SHA256_ALGORITHM,nullptr,0) < 0) fail("Cannot initialize SHA-256."); }
        ~Algorithm() { BCryptCloseAlgorithmProvider(h,0); }
    } algorithm;
    std::array<unsigned char,32> hash{};
    if (BCryptHash(algorithm.h,nullptr,0,(PUCHAR)bytes.data(),ULONG(bytes.size()),hash.data(),ULONG(hash.size())) < 0)
        fail("Cannot calculate the file revision.");
    constexpr char digits[] = "0123456789abcdef";
    string out;
    for (auto c : hash) { out += digits[c >> 4]; out += digits[c & 15]; }
    return out;
}
void validate_text(const string& bytes) {
    if (bytes.size() > max_note_bytes) fail("This note exceeds the 32 MiB editing limit.");
    if (bytes.find('\0') != string::npos) fail("This file contains binary data.");
    if (!bytes.empty() && !MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,bytes.data(),int(bytes.size()),nullptr,0))
        fail("This file needs UTF-8 encoding.");
}
string read_handle(HANDLE h) {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(h,&info)) fail_os("Cannot inspect file");
    if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || storage::onHandle(h,info.dwFileAttributes)!=storage::Availability::local) fail("Expected a locally available regular file.");
    if (info.nFileSizeHigh || info.nFileSizeLow > max_note_bytes) fail("This note exceeds the 32 MiB editing limit.");
    string data(info.nFileSizeLow, '\0');
    DWORD got = 0;
    if (!ReadFile(h,data.data(),DWORD(data.size()),&got,nullptr) || got != data.size()) fail("The file changed while being read.");
    validate_text(data);
    return data;
}
HANDLE open_file(const fs::path& path, bool hold_revision) {
    auto h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE | (hold_revision ? 0 : FILE_SHARE_WRITE),
                         nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN | FILE_FLAG_OPEN_NO_RECALL, nullptr);
    if (h==INVALID_HANDLE_VALUE) fail_os("Cannot read file");
    return h;
}
string read_file(const fs::path& path) { Handle h(open_file(path,false)); return read_handle(h.value); }
string without_bom(const string& s) { return s.starts_with(bom) ? s.substr(3) : s; }
string encode_edit(const string& incoming, const string& original) {
    validate_text(incoming);
    bool has_crlf = original.find("\r\n") != string::npos;
    bool has_lf = false;
    for (size_t i = 0; i < original.size(); ++i)
        if (original[i] == '\n' && (!i || original[i-1]!='\r')) { has_lf=true; break; }
    string out = original.starts_with(bom) ? bom : "";
    auto first = incoming.starts_with(bom) ? 3u : 0u;
    for (size_t i = first; i < incoming.size(); ++i) {
        if (incoming[i]=='\n' && has_crlf && !has_lf && (i==first || incoming[i-1]!='\r')) out += '\r';
        out += incoming[i];
    }
    validate_text(out);
    return out;
}
string unique_token() {
    std::array<unsigned char,12> bytes{};
    if (BCryptGenRandom(nullptr, bytes.data(), ULONG(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) fail("Cannot allocate a unique recovery name.");
    constexpr char hex[]="0123456789abcdef";
    string out;
    for (auto c:bytes) { out+=hex[c>>4]; out+=hex[c&15]; }
    return out;
}
void publish(const fs::path& dest,const string& data,bool replace) {
    validate_text(data);
    auto temp = dest.parent_path() / wide(".iabrain-" + unique_token() + ".tmp");
    Handle h(CreateFileW(temp.c_str(),GENERIC_WRITE,0,nullptr,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,nullptr));
    if(h.value==INVALID_HANDLE_VALUE) fail_os("Cannot create a temporary note");
    try {
        DWORD done=0;
        if (!WriteFile(h.value,data.data(),DWORD(data.size()),&done,nullptr) || done!=data.size() || !FlushFileBuffers(h.value))
            fail_os("Cannot finish writing the note");
        h.close();
        BOOL ok = replace ? ReplaceFileW(dest.c_str(),temp.c_str(),nullptr,0,nullptr,nullptr)
                          : MoveFileExW(temp.c_str(),dest.c_str(),MOVEFILE_WRITE_THROUGH);
        if (!ok) fail_os(replace ? "Cannot replace the original note" : "Cannot create the note. Check for an existing file");
    } catch (...) {
        h.close();
        DeleteFileW(temp.c_str());
        throw;
    }
}

struct Link {
    string target;
    bool markdown;
    size_t start=0,length=0;
    bool angle=false;
};
struct Note {
    string path,title,revision,folded;
    std::vector<string> tags,aliases;
    std::vector<Link> links;
    std::vector<std::pair<string,int>> terms;
    fs::file_time_type time{};
    std::uintmax_t size=0;
};
void add_terms(std::unordered_map<string,int>& weights,const string& text,int weight) {
    static const std::unordered_set<string> stop={
        "about","after","also","and","are","been","before","between","both","but","can","could","did","does",
        "each","else","from","for","has","have","how","into","its","may","more","most","note","notes","not","of",
        "one","other","our","should","some","such","than","that","the","their","them","then","there","these",
        "they","this","those","through","under","use","used","using","was","were","what","when","where","which",
        "while","will","with","would","you","your","uma","umas","uns","para","por","com","das","dos","que","são",
        "seu","sua","isso","esse","essa","como","mais","não","ser","sem","pela","pelo","aos","pode","nas","nos",
        "http","https","www","com","markdown","tags","title","aliases","true","false"};
    size_t i=0;
    auto word=[](unsigned char c){return c>=128 || std::isalnum(c);};
    size_t limit=std::min<size_t>(text.size(),128*1024);
    while(i<limit) {
        if(!word((unsigned char)text[i])) {++i;continue;}
        size_t at=i;
        while(i<text.size() && word((unsigned char)text[i])) ++i;
        if(i-at<3 || i-at>60) continue;
        auto term=text.substr(at,i-at);
        if(stop.contains(term) || std::all_of(term.begin(),term.end(),[](unsigned char c){return std::isdigit(c);})) continue;
        auto& count=weights[term];count=std::min(count+weight,64);
    }
}
void prepare_terms(Note& n) {
    std::unordered_map<string,int> weights;
    add_terms(weights,n.folded,1);
    add_terms(weights,lower(n.title),8);
    for(auto& alias:n.aliases) add_terms(weights,lower(alias),4);
    for(auto& tag:n.tags) {auto term=lower(tag);weights["#"+term]=24;add_terms(weights,term,4);}
    n.terms.assign(weights.begin(),weights.end());
    const auto ranked=[](const auto& a,const auto& b){return a.second!=b.second?a.second>b.second:a.first<b.first;};
    if(n.terms.size()>160) {
        std::partial_sort(n.terms.begin(),n.terms.begin()+160,n.terms.end(),ranked);
        n.terms.resize(160);
    }
}
void add_value(std::vector<string>& v,string text) {
    text = unquote(std::move(text));
    if (!text.empty() && std::find(v.begin(),v.end(),text)==v.end()) v.push_back(std::move(text));
}
void yaml_values(std::vector<string>& values, string text, bool tags) {
    text=trim(text);
    if (text.starts_with('[') && text.ends_with(']')) text=text.substr(1,text.size()-2);
    std::istringstream stream(text);
    for(string v;std::getline(stream,v,',');) {
        v=unquote(v);
        if(tags && v.starts_with('#')) v.erase(0,1);
        add_value(values,v);
    }
}
bool tag_char(unsigned char c) { return c>=128 || std::isalnum(c) || c=='_' || c=='-' || c=='/'; }
void parse_line(Note& n,const string& line,const string& raw,size_t base,size_t& code_end,bool header=false) {
    for(size_t i=code_end>base?code_end-base:0;i<line.size();) {
        if(line[i]=='\\') {i += 2; continue;}
        if(line[i]==char(96)) {
            size_t end=i;
            while(end<line.size() && line[end]==char(96)) ++end;
            const auto count=end-i;
            auto next=raw.find_first_of("\n`",base+end);
            while(next!=string::npos) {
                if(raw[next]=='\n') {
                    size_t following=next+1;
                    while(following<raw.size() && (raw[following]==' '||raw[following]=='\t'||raw[following]=='\r'))++following;
                    if(following==raw.size()||raw[following]=='\n')break;
                    next=raw.find_first_of("\n`",following);continue;
                }
                auto last=next+1;while(last<raw.size() && raw[last]==char(96))++last;
                if(last-next==count) {code_end=last;break;}
                next=raw.find_first_of("\n`",last);
            }
            i=code_end>base+i ? code_end-base : end;
            continue;
        }
        if(line.compare(i,2,"[[")==0) {
            auto end=line.find("]]",i+2);
            if(end!=string::npos) {
                size_t first=i+2,last=line.find('|',first);
                if(last==string::npos||last>end)last=end;
                while(first<last && std::isspace((unsigned char)line[first]))++first;
                while(last>first && std::isspace((unsigned char)line[last-1]))--last;
                if(first<last) n.links.push_back({line.substr(first,last-first),false,base+first,last-first});
                i=end+2;continue;
            }
        }
        if(!header && line.compare(i,2,"](")==0) {
            size_t j=i+2;
            while(j<line.size() && line[j]==' ') ++j;
            bool angle=j<line.size() && line[j]=='<';
            size_t start=j+(angle?1:0);
            j=start;
            int nesting=0;
            while(j<line.size()) {
                if(line[j]=='\\' && j+1<line.size()) {j+=2;continue;}
                if(angle) {if(line[j]=='>') break;}
                else {
                    if(line[j]==')') { if(!nesting) break; --nesting; }
                    if(line[j]=='(') ++nesting;
                    if(line[j]==' ' || line[j]=='\t') break;
                }
                ++j;
            }
            if(j<line.size() && j>start) {
                auto dest=line.substr(start,j-start);
                if(dest.find(':')==string::npos && !dest.starts_with("//")) n.links.push_back({dest,true,base+start,j-start,angle});
            }
            i=std::max(j,i+2);continue;
        }
        if(!header && line[i]=='#' && (i==0 || !tag_char((unsigned char)line[i-1]))) {
            size_t j=i+1;
            bool word=false;
            while(j<line.size() && tag_char((unsigned char)line[j])) {
                word = word || !std::isdigit((unsigned char)line[j]); ++j;
            }
            if(word) add_value(n.tags,line.substr(i+1,j-i-1));
            i=j;continue;
        }
        ++i;
    }
}
Note parse_note(const string& path,const string& raw) {
    Note n;
    n.path=path;
    n.title=file_string(fs::path(wide(path)).stem());
    n.revision=hash_bytes(raw);
    const string text=without_bom(raw);
    n.folded=lower(text);
    std::istringstream stream(text);
    size_t line_number=0,fence_count=0;
    size_t line_end=raw.starts_with(bom)?3:0,code_end=0;
    char fence=0;
    bool in_header=false;
    string property;
    for(string line;std::getline(stream,line);) {
        size_t base=line_end;line_end+=line.size()+1;
        string s=trim(line);
        if(++line_number==1 && s=="---") {in_header=true;continue;}
        if(in_header) {
            if(s=="---" || s=="...") {in_header=false;continue;}
            parse_line(n,line,raw,base,code_end,true);
            if(s.starts_with("- ")) {
                if(property=="tags" || property=="tag") yaml_values(n.tags,s.substr(2),true);
                if(property=="aliases" || property=="alias") yaml_values(n.aliases,s.substr(2),false);
                continue;
            }
            auto colon=s.find(':');
            if(colon==string::npos) { property.clear(); continue;}
            property=lower(trim(s.substr(0,colon)));
            const auto value=s.substr(colon+1);
            if(property=="tags" || property=="tag") yaml_values(n.tags,value,true);
            if(property=="aliases" || property=="alias") yaml_values(n.aliases,value,false);
            if(property=="title" && !unquote(value).empty()) n.title=unquote(value);
            continue;
        }
        if(base<code_end) {
            if(code_end<base+line.size())parse_line(n,line,raw,base,code_end);
            continue;
        }
        if(!fence&&(line.starts_with("    ")||line.starts_with('\t')))continue;
        size_t run=0;
        if(!s.empty() && (s[0]==char(96) || s[0]=='~'))
            while(run<s.size() && s[run]==s[0]) ++run;
        if(run>=3 && !fence) {fence=s[0];fence_count=run;continue;}
        if(fence) {
            if(run>=fence_count && s[0]==fence && trim(s.substr(run)).empty()) fence=0;
            continue;
        }
        parse_line(n,line,raw,base,code_end);
    }
    prepare_terms(n);
    return n;
}

struct Index {
    fs::path root;
    bool curated=false;
    std::map<string,Note> notes;
    std::map<string,std::uintmax_t> files;
    std::set<string> folders;
    std::unordered_map<string,string> paths;
    std::unordered_map<string,std::vector<string>> names,backlinks;
    std::unordered_map<string,std::vector<std::pair<string,string>>> outgoing;
    struct Redirect {
        string to;
        std::vector<string> aliases;
        bool operator==(const Redirect&) const = default;
    };
    std::map<string,Redirect> redirects;
    std::unordered_map<string,std::vector<string>> former_locations;
    string redirect_error;
    struct Posting {const Note* note;double frequency;};
    std::unordered_map<string,std::vector<Posting>> postings;
    std::unordered_map<const Note*,double> norms;
    bool related_dirty=true;
    std::chrono::steady_clock::time_point last_scan{};
    size_t skipped=0;
    struct Watch {
        HANDLE handle=INVALID_HANDLE_VALUE;
        ~Watch() {if(handle!=INVALID_HANDLE_VALUE) FindCloseChangeNotification(handle);}
    };
    std::unique_ptr<Watch> watch;
};
string decode_url(const string& input) {
    string out;
    auto hex=[](unsigned char c)->int {
        if(c>='0' && c<='9') return c-'0';
        c=static_cast<unsigned char>(std::tolower(c));
        return c>='a' && c<='f' ? c-'a'+10 : -1;
    };
    for(size_t i=0;i<input.size();++i) {
        if(input[i]=='\\' && i+1<input.size() && std::string_view("() []<>").find(input[i+1])!=std::string_view::npos) {
            out+=input[++i];continue;
        }
        if(input[i]=='%' && i+2<input.size()) {
            int a=hex(input[i+1]),b=hex(input[i+2]);
            if(a>=0 && b>=0) { out+=char(a*16+b);i+=2;continue; }
        }
        out+=input[i];
    }
    return out;
}
string resolve_link(const Index& idx,const string& origin,const Link& link) {
    string target=trim(link.target);
    if(auto bar=target.find('|');!link.markdown && bar!=string::npos) target.resize(bar);
    if(auto hash=target.find('#');hash!=string::npos) target.resize(hash);
    if(target.empty()) return idx.notes.contains(origin) ? origin : string{};
    if(link.markdown) target=decode_url(target);
    if(target.empty() || target.find(':')!=string::npos || target.find('\0')!=string::npos) return {};
    std::replace(target.begin(),target.end(),'\\','/');
    if(target.starts_with("//")) return {};
    try {
        bool rooted=target.starts_with('/');
        if(rooted) target.erase(0,1);
        const fs::path target_path=wide(target), source_dir=fs::path(wide(origin)).parent_path();
        auto exact=[&](const fs::path& candidate)->string {
            auto key=lower(file_string(candidate.lexically_normal()));
            for(const auto& suffix: {""s,".md"s,".markdown"s}) {
                auto it=idx.paths.find(key+suffix);
                if(it!=idx.paths.end()) return it->second;
            }
            return {};
        };
        if(!rooted && (link.markdown || !target_path.has_parent_path() || target.starts_with('.')))
            if(auto found=exact(source_dir/target_path);!found.empty()) return found;
        if(auto found=exact(target_path);!found.empty()) return found;
        if(!rooted && (link.markdown || target_path.has_parent_path())) {
            if(auto it=idx.former_locations.find(origin);it!=idx.former_locations.end()) {
                string only;
                for(const auto& old:it->second) {
                    auto candidate=exact(fs::path(wide(old)).parent_path()/target_path);
                    if(!candidate.empty() && candidate!=only) {
                        if(!only.empty()) return {};
                        only=candidate;
                    }
                }
                if(!only.empty()) return only;
            }
        }
        if(link.markdown || rooted || target_path.has_parent_path()) return {};
        string term=lower(target);
        if(note_path(term)) term=lower(file_string(target_path.stem()));
        auto it=idx.names.find(term);
        if(it==idx.names.end()) return {};
        int best=-1;
        string match;
        auto from=lower(file_string(source_dir))+"/";
        for(const auto& candidate:it->second) {
            auto parent=lower(file_string(fs::path(wide(candidate)).parent_path()))+"/";
            int common=0;
            for(size_t p=0;p<from.size() && p<parent.size() && from[p]==parent[p];++p)
                if(from[p]=='/') ++common;
            if(common>best) {best=common;match=candidate;}
            else if(common==best && candidate!=match) match.clear();
        }
        return match;
    } catch(const std::runtime_error&) { return {}; }
}
void relink(Index& idx) {
    idx.related_dirty=true;
    idx.paths.clear(); idx.names.clear(); idx.backlinks.clear(); idx.outgoing.clear();idx.former_locations.clear();
    for(const auto& [path,n]:idx.notes) {
        idx.paths[lower(path)]=path;
        std::set<string> keys={lower(n.title),lower(file_string(fs::path(wide(path)).stem()))};
        for(const auto& alias:n.aliases) keys.insert(lower(alias));
        for(const auto& key:keys) idx.names[key].push_back(path);
    }
    std::unordered_map<string,string> follow;
    for(const auto& [from,r]:idx.redirects) follow[lower(from)]=lower(r.to);
    auto live_paths=idx.paths;
    std::unordered_map<string,std::set<string>> legacy_names;
    for(const auto& [from,r]:idx.redirects) {
        const string old=lower(from);
        if(live_paths.contains(old)) continue;
        string next=lower(r.to);
        std::set<string> visited={old};
        while(!live_paths.contains(next) && follow.contains(next) && visited.insert(next).second) next=follow.at(next);
        auto live=live_paths.find(next);
        if(live==live_paths.end()) continue;
        idx.paths[old]=live->second;
        idx.former_locations[live->second].push_back(from);
        legacy_names[lower(file_string(fs::path(wide(from)).stem()))].insert(live->second);
        for(const auto& alias:r.aliases) legacy_names[lower(alias)].insert(live->second);
    }
    for(const auto& [alias,paths]:legacy_names) if(!idx.names.contains(alias))
        idx.names[alias]=std::vector<string>(paths.begin(),paths.end());
    for(const auto& [path,n]:idx.notes) {
        std::set<std::pair<string,string>> unique;
        std::set<string> destinations;
        for(const auto& link:n.links) {
            auto to=resolve_link(idx,path,link);
            if(unique.emplace(link.target,to).second) idx.outgoing[path].emplace_back(link.target,to);
            if(!to.empty() && destinations.insert(to).second) idx.backlinks[to].push_back(path);
        }
    }
}
using Redirects=std::map<string,Index::Redirect>;
bool load_redirects(Index& idx) {
    const auto file=idx.root/L".ia-brain"/L"redirects.json";
    Redirects newest;
    string error;
    try {
        if(fs::exists(file)) {
            ParentLocks parents(idx.root,L".ia-brain",false);
            auto rules=json::parse(read_file(file));
            if(rules.value("version",0)!=1 || !rules.at("entries").is_array()) fail("Unsupported redirect format.");
            for(const auto& e:rules.at("entries")) {
                auto from=normalize_path(e.at("from").get<string>()),to=normalize_path(e.at("to").get<string>());
                if(idx.curated&&(protected_topic_path(wide(from))||protected_topic_path(wide(to)))) continue;
                if(!note_path(from) || !note_path(to)) fail("Expected a note path in the redirect file.");
                newest.emplace(from,Index::Redirect{to,e.at("aliases").get<std::vector<string>>()});
            }
        }
    } catch(const std::exception& e) {newest.clear();error="Cannot read .ia-brain/redirects.json: "s+e.what();}
    bool change=newest!=idx.redirects || error!=idx.redirect_error;
    idx.redirects=std::move(newest);idx.redirect_error=std::move(error);
    return change;
}
void write_redirects(const Index& idx,const Redirects& redirects) {
    ParentLocks parents(idx.root,L".ia-brain",true);
    const auto file=idx.root/L".ia-brain"/L"redirects.json";
    check_component(file,false);
    json entries=json::array();
    for(const auto& [from,r]:redirects) entries.push_back({{"from",from},{"to",r.to},{"aliases",r.aliases}});
    json doc={{"version",1},{"entries",std::move(entries)}};
    publish(file,doc.dump(2),fs::exists(file));
}
void rescan(Index& idx,bool rehash=false) {
    idx.curated=curated_vault(idx.root);
    std::set<string> seen;
    std::set<string> dirs;
    std::map<string,std::uintmax_t> files;
    size_t skipped=0;
    bool changed=load_redirects(idx);
    std::error_code ec;
    fs::recursive_directory_iterator it(idx.root,fs::directory_options::skip_permission_denied,ec),end;
    if(ec) fail("Cannot read the vault directory.");
    while(it!=end) {
        auto full=it->path();
        try {
            auto name=file_string(full.filename());
            const auto relative=full.lexically_relative(idx.root);
            if(excluded(name) || (idx.curated&&protected_topic_path(relative.wstring()))) {
                it.disable_recursion_pending();
            } else {
                DWORD attrs=GetFileAttributesW(full.c_str());
                if(storage::atPath(full,attrs)!=storage::Availability::local) fail("Unavailable vault entry.");
                auto path=file_string(relative);
                if(attrs & FILE_ATTRIBUTE_DIRECTORY) dirs.insert(path);
                else {
                    auto size=it->file_size();
                    if(!note_path(path)) files[path]=size;
                    else {
                        auto time=it->last_write_time();
                        auto old=idx.notes.find(path);
                        if(rehash || old==idx.notes.end() || old->second.size!=size || old->second.time!=time) {
                            auto note=parse_note(path,read_file(guarded_path(idx.root,path,true)));
                            note.time=time; note.size=size; idx.notes[path]=std::move(note);
                            changed=true;
                        }
                        seen.insert(path);
                    }
                }
            }
        } catch(const std::exception&) { ++skipped; it.disable_recursion_pending(); }
        it.increment(ec);
        if(ec) { ++skipped; ec.clear(); }
    }
    for(auto n=idx.notes.begin();n!=idx.notes.end();) {
        if(!seen.contains(n->first)) {n=idx.notes.erase(n); changed=true;}
        else ++n;
    }
    idx.files=std::move(files); idx.folders=std::move(dirs); idx.skipped=skipped;
    if(changed) relink(idx);
    idx.last_scan=std::chrono::steady_clock::now();
}
void record(Index& idx,const string& path,const fs::path& full,const string& raw,bool update_links=true) {
    auto parent=fs::path(wide(path)).parent_path();
    while(!parent.empty()) { idx.folders.insert(file_string(parent)); parent=parent.parent_path(); }
    if(!note_path(path)) {idx.files[path]=raw.size();return;}
    auto old=idx.notes.find(path);
    if(old!=idx.notes.end() && old->second.revision==hash_bytes(raw)) return;
    auto note=parse_note(path,raw);
    std::error_code ec;
    note.time=fs::last_write_time(full,ec);
    note.size=raw.size();
    idx.notes[path]=std::move(note);
    if(update_links)relink(idx);
}
json listing(const Index& idx) {
    json notes=json::array(),files=json::array();
    for(const auto& [p,n]:idx.notes) notes.push_back({{"path",p},{"title",n.title},{"tags",n.tags}});
    for(const auto& [p,size]:idx.files) files.push_back({{"path",p},{"size",size}});
    json data={{"name",file_string(idx.root.filename())},{"notes",std::move(notes)},{"folders",idx.folders},
               {"files",std::move(files)},{"skipped",idx.skipped}};
    if(!idx.redirect_error.empty()) data["warning"]=idx.redirect_error;
    return data;
}
json read_result(Index& idx,const string& p,const fs::path& full,const string& raw) {
    record(idx,p,full,raw);
    json result={{"path",p},{"content",without_bom(raw)},{"links",json::array()},{"backlinks",json::array()},{"tags",json::array()}};
    if(!note_path(p)) {
        result["title"]=file_string(full.stem()); result["revision"]=hash_bytes(raw); return result;
    }
    const auto& n=idx.notes.at(p);
    result["title"]=n.title; result["revision"]=n.revision; result["tags"]=n.tags;
    if(auto it=idx.outgoing.find(p);it!=idx.outgoing.end())
        for(const auto& [target,resolved]:it->second) result["links"].push_back({{"target",target},{"path",resolved.empty()?json(nullptr):json(resolved)}});
    if(auto it=idx.backlinks.find(p);it!=idx.backlinks.end())
        for(const auto& from:it->second) result["backlinks"].push_back({{"path",from},{"title",idx.notes.at(from).title}});
    return result;
}
json graph(const Index& idx) {
    json nodes=json::array(),edges=json::array();
    for(const auto& [p,n]:idx.notes) {
        nodes.push_back({{"id",p},{"label",n.title},{"tags",n.tags}});
        if(auto it=idx.backlinks.find(p);it!=idx.backlinks.end())
            for(const auto& from:it->second) edges.push_back({{"source",from},{"target",p}});
    }
    return {{"nodes",std::move(nodes)},{"edges",std::move(edges)}};
}
string excerpt(const string& body,size_t pos) {
    size_t start=pos==string::npos || pos<55 ? 0 : pos-55;
    start=std::min(start,body.size());
    while(start<body.size() && ((unsigned char)body[start]&0xc0)==0x80) ++start;
    size_t end=std::min(body.size(),start+180);
    while(end<body.size() && ((unsigned char)body[end]&0xc0)==0x80) ++end;
    string s=body.substr(start,end-start);
    for(auto& c:s) if(c=='\r'||c=='\n'||c=='\t') c=' ';
    return trim(s);
}
json search(const Index& idx,const json& args) {
    auto q=lower(trim(args.value("query",""s)));
    std::istringstream stream(q);
    std::vector<string> terms;
    for(string term;stream>>term;) terms.push_back(std::move(term));
    struct Hit {const Note* note; int score; size_t at;};
    std::vector<Hit> hits;
    int limit=std::clamp(args.value("limit",80),1,1000);
    for(const auto& [p,n]:idx.notes) {
        auto title=lower(n.title),path=lower(p);
        int score=0; size_t at=string::npos;
        bool all=true;
        for(const auto& term:terms) {
            int weight=0;
            bool filter=term.starts_with('#') || term.starts_with("tag:");
            bool path_filter=term.starts_with("path:");
            const string tag=filter ? term.substr(term.starts_with('#')?1:4) : term;
            if(path_filter) {
                if(path.find(term.substr(5))!=string::npos) weight=40;
            } else {
                for(const auto& t:n.tags) if(lower(t)==tag) {weight+=45;break;}
                if(!filter) {
                    if(title==term) weight+=100;
                    else if(title.starts_with(term)) weight+=55;
                    else if(title.find(term)!=string::npos) weight+=35;
                    if(path.find(term)!=string::npos) weight+=12;
                    auto match=n.folded.find(term);
                    if(match!=string::npos) {
                        at=std::min(at,match);weight+=8;
                        for(int i=0;i<5 && (match=n.folded.find(term,match+term.size()))!=string::npos;++i) weight+=2;
                    }
                }
            }
            if(!weight) {all=false;break;}
            score+=weight;
        }
        if(all) hits.push_back({&n,score,at});
    }
    auto order=[](const Hit& a,const Hit& b){return a.score!=b.score?a.score>b.score:a.note->path<b.note->path;};
    size_t count=std::min(size_t(limit),hits.size());
    std::partial_sort(hits.begin(),hits.begin()+count,hits.end(),order);
    json results=json::array();
    for(size_t i=0;i<count;++i) {
        const auto& h=hits[i];
        string snippet;
        // Only fetch original-case text for visible matches. The search index holds one folded copy.
        try {snippet=excerpt(without_bom(read_file(guarded_path(idx.root,h.note->path,true))),h.at);}
        catch(const std::exception&) {snippet=excerpt(h.note->folded,h.at);}
        results.push_back({{"path",h.note->path},{"title",h.note->title},{"snippet",snippet},{"score",h.score}});
    }
    return {{"results",std::move(results)},{"total",hits.size()}};
}
double idf(size_t documents,size_t frequency) {
    return 1.0+std::log((1.0+documents)/(1.0+frequency));
}
void prepare_related(Index& idx) {
    if(!idx.related_dirty) return;
    idx.postings.clear();idx.norms.clear();
    for(const auto& [path,n]:idx.notes)
        for(const auto& [term,count]:n.terms)
            idx.postings[term].push_back({&n,1.0+std::log(double(count))});
    for(const auto& [term,posting]:idx.postings) {
        double rarity=idf(idx.notes.size(),posting.size());
        for(const auto& p:posting) {double w=rarity*p.frequency;idx.norms[p.note]+=w*w;}
    }
    for(auto& [n,norm]:idx.norms) norm=std::sqrt(norm);
    idx.related_dirty=false;
}
json related(Index& idx,const json& args) {
    auto source=idx.paths.find(lower(normalize_path(args.at("path").get<string>())));
    if(source==idx.paths.end()) fail("Open an indexed note to find related notes.");
    auto& central=idx.notes.at(source->second);
    prepare_related(idx);
    struct Match {double dot=0,first_w=0,second_w=0;string first,second,tag;};
    std::unordered_map<const Note*,Match> matches;
    for(const auto& [term,count]:central.terms) {
        const auto& posting=idx.postings.at(term);
        if(idx.notes.size()>8 && posting.size()*5>=idx.notes.size()*4 && !term.starts_with('#')) continue;
        double w=idf(idx.notes.size(),posting.size());
        double factor=(1.0+std::log(double(count)))*w*w;
        for(const auto& p:posting) {
            if(p.note==&central) continue;
            double contribution=factor*p.frequency;
            auto& m=matches[p.note];m.dot+=contribution;
            if(term.starts_with('#') && (m.tag.empty() || term<m.tag)) m.tag=term;
            if(contribution>m.first_w || (contribution==m.first_w && term<m.first)) {
                m.second=m.first;m.second_w=m.first_w;m.first=term;m.first_w=contribution;
            } else if(contribution>m.second_w || (contribution==m.second_w && term<m.second)) {
                m.second=term;m.second_w=contribution;
            }
        }
    }
    struct Hit {const Note* note; const Match* match; double score;};
    std::vector<Hit> hits;
    for(const auto& [note,m]:matches) {
        double s=m.dot/(idx.norms.at(note)*idx.norms.at(&central));
        if(s>0) hits.push_back({note,&m,s});
    }
    size_t cap=std::min(hits.size(),size_t(std::clamp(args.value("limit",5),1,50)));
    std::partial_sort(hits.begin(),hits.begin()+cap,hits.end(),[](const auto& a,const auto& b){
        return a.score!=b.score?a.score>b.score:a.note->path<b.note->path;});
    json results=json::array();
    for(size_t i=0;i<cap;++i) {
        const auto& h=hits[i];const auto& m=*h.match;
        auto reason=!m.tag.empty() ? "Both notes use "+m.tag : "Both notes mention "+m.first+(m.second.empty()?"":" and "+m.second);
        results.push_back({{"path",h.note->path},{"title",h.note->title},
            {"score",std::clamp(int(std::lround(h.score*100)),1,100)},{"reason",reason}});
    }
    return {{"results",std::move(results)}};
}
struct MutationLock {
    Handle mutex;
    explicit MutationLock(const fs::path& root) : mutex(CreateMutexW(nullptr,FALSE,
        wide("Local\\IABrainVault-"+hash_bytes(lower(file_string(root)))).c_str())) {
        if(!mutex.value) fail_os("Cannot coordinate vault edits");
        auto state=WaitForSingleObject(mutex.value,10000);
        if(state!=WAIT_OBJECT_0 && state!=WAIT_ABANDONED) fail("Another IA Brain window is busy editing this vault.");
    }
    ~MutationLock() {ReleaseMutex(mutex.value);}
};
fs::path vault_root(const fs::path& supplied) {
    if(supplied.empty()) fail("Choose a vault folder first.");
    auto root=fs::absolute(supplied).lexically_normal();
    if(root.filename().empty() && root!=root.root_path()) root=root.parent_path();
    auto native=root.make_preferred().native();
    // The recovery directory and snapshot ID can push ordinary vault paths past MAX_PATH.
    // Use a full extended-length path consistently across Win32 and std::filesystem.
    if(!native.starts_with(L"\\\\?\\")) {
        if(native.starts_with(L"\\\\.\\")) fail("Choose a Windows filesystem folder.");
        root=native.starts_with(L"\\\\") ? L"\\\\?\\UNC\\"+native.substr(2) : L"\\\\?\\"+native;
    }
    storage::localFolder(root);
    check_component(root,true);
    if(!(GetFileAttributesW(root.c_str()) & FILE_ATTRIBUTE_DIRECTORY)) fail("The vault path must be a directory.");
    return root;
}
string string_field(const json& a,const char* name) {
    if(!a.contains(name) || !a[name].is_string()) fail("Expected a text value for "s+name+".");
    return a.at(name).get<string>();
}
void check_revision(const string& original,const json& a) {
    if(hash_bytes(original)!=string_field(a,"revision"))
        fail("Conflict: this file changed on disk. Reopen it before saving, moving or deleting.");
}
string editable(const json& a,const char* field) {
    auto p=normalize_path(string_field(a,field));
    if(!editable_path(p)) fail("Choose a Markdown note, canvas or base.");
    return p;
}
void validate_document(const string& p,const string& content) {
    if(lower(file_string(fs::path(wide(p)).extension()))!=".canvas") return;
    const auto parsed=json::parse(content,nullptr,false);
    if(!parsed.is_object() || !parsed.contains("nodes") || !parsed["nodes"].is_array() ||
       !parsed.contains("edges") || !parsed["edges"].is_array()) fail("A canvas needs valid JSON with nodes and edges arrays.");
}
constexpr std::string_view trash_prefix=".trash/IA Brain V1/";
string restore_original(const string& trash_path) {
    if(!trash_path.starts_with(trash_prefix)) fail("Choose an IA Brain trash entry.");
    const size_t start=trash_prefix.size(), slash=trash_path.find('/',start);
    if(slash==string::npos || slash-start!=24 || !std::all_of(trash_path.begin()+start,trash_path.begin()+slash,
            [](char c){return (c>='a'&&c<='f')||(c>='0'&&c<='9');})) fail("Invalid trash entry.");
    return normalize_path(trash_path.substr(slash+1));
}
json trash_list(const Index& idx) {
    const fs::path prefix=native_relative(string(trash_prefix.substr(0,trash_prefix.size()-1)));
    auto top=idx.root/prefix;
    json items=json::array();
    if(!fs::exists(top)) return {{"items",std::move(items)}};
    ParentLocks parents(idx.root,prefix,false);
    std::error_code ec;
    fs::recursive_directory_iterator it(top,fs::directory_options::skip_permission_denied,ec),end;
    while(it!=end) {
        auto attrs=GetFileAttributesW(it->path().c_str());
        if(storage::atPath(it->path(),attrs)!=storage::Availability::local ||
           (idx.curated&&protected_topic_path(it->path().lexically_relative(idx.root).wstring()))) it.disable_recursion_pending();
        else if(!(attrs&FILE_ATTRIBUTE_DIRECTORY)) {
            auto rel=file_string(it->path().lexically_relative(idx.root));
            try {
                auto p=restore_original(rel);
                if(editable_path(p)) items.push_back({{"path",p},{"trashPath",rel}});
            } catch(const std::exception&) {}
        }
        it.increment(ec);
        if(ec) ec.clear();
    }
    return {{"items",std::move(items)}};
}
fs::path history_directory(const string& p) {return fs::path(L".ia-brain")/L"history"/wide(hash_bytes(lower(p)));}
bool valid_version_id(const string& id) {
    // yyyyMMddTHHmmssSSSZ-sha256
    if(id.size()!=84 || id[8]!='T' || id[18]!='Z' || id[19]!='-') return false;
    for(size_t i=0;i<18;++i) if(i!=8 && !(id[i]>='0'&&id[i]<='9')) return false;
    return std::all_of(id.begin()+20,id.end(),[](char c){return (c>='0'&&c<='9')||(c>='a'&&c<='f');});
}
string history_stamp() {
    SYSTEMTIME t{};GetSystemTime(&t);
    char stamp[32]{};
    std::snprintf(stamp,sizeof(stamp),"%04u%02u%02uT%02u%02u%02u%03uZ",t.wYear,t.wMonth,t.wDay,t.wHour,t.wMinute,t.wSecond,t.wMilliseconds);
    return stamp;
}
std::vector<string> version_ids(const fs::path& where) {
    std::vector<string> ids;
    std::error_code ec;
    fs::directory_iterator it(where,ec),end;
    if(ec) fail("Cannot read file history.");
    for(;it!=end;it.increment(ec)) {
        if(ec) fail("Cannot read file history.");
        auto attrs=GetFileAttributesW(it->path().c_str());
        if((attrs&FILE_ATTRIBUTE_DIRECTORY)||storage::atPath(it->path(),attrs)!=storage::Availability::local) continue;
        auto id=file_string(it->path().filename());
        if(valid_version_id(id)) ids.push_back(id);
    }
    std::sort(ids.begin(),ids.end(),std::greater<string>());
    return ids;
}
void save_version(const fs::path& root,const string& path,const string& raw) {
    auto folder=history_directory(path);
    ParentLocks parents(root,folder,true);
    auto hash=hash_bytes(raw);
    auto where=root/folder;
    auto ids=version_ids(where);
    if(!ids.empty() && ids.front().substr(20)==hash) return;
    auto dst=where/wide(history_stamp()+"-"+hash);
    if(!fs::exists(dst)) publish(dst,raw,false);
    // Keep the newest twenty snapshots. Only remove files with the exact version ID grammar.
    ids=version_ids(where);
    for(size_t i=20;i<ids.size();++i) DeleteFileW((where/wide(ids[i])).c_str());
}
json versions(const fs::path& root,const string& path) {
    auto dir=history_directory(path);
    json items=json::array();
    if(!fs::exists(root/dir)) return {{"items",std::move(items)}};
    ParentLocks parents(root,dir,false);
    for(const auto& id:version_ids(root/dir)) {
        auto date=id.substr(0,4)+"-"+id.substr(4,2)+"-"+id.substr(6,2)+"T"+id.substr(9,2)+":"+id.substr(11,2)+":"+id.substr(13,2)+"."+id.substr(15,3)+"Z";
        items.push_back({{"id",id},{"date",date},{"revision",id.substr(20)},{"size",fs::file_size(root/dir/wide(id))}});
    }
    return {{"items",std::move(items)}};
}
string load_version(const fs::path& root,const string& path,const string& id) {
    if(!valid_version_id(id)) fail("Invalid file history ID.");
    auto dir=history_directory(path);
    ParentLocks parents(root,dir,false);
    auto raw=read_file(root/dir/wide(id));
    if(hash_bytes(raw)!=id.substr(20)) fail("The recovery copy has changed on disk.");
    return raw;
}
void rename_history(const fs::path& root,const string& from,const string& to) {
    auto old=history_directory(from),next=history_directory(to);
    if(old==next || !fs::exists(root/old)) return;
    ParentLocks source(root,old,false),dest(root,next,true);
    for(const auto& id:version_ids(root/old)) {
        auto s=root/old/wide(id),d=root/next/wide(id);
        MoveFileExW(s.c_str(),d.c_str(),MOVEFILE_WRITE_THROUGH);
    }
}
struct TextEdit {size_t offset,length;string replacement;};
struct LinkEdits {string path,revision;std::vector<TextEdit> changes;};
struct AttachmentPaths {
    std::unordered_map<string,string> exact,names;
    explicit AttachmentPaths(const Index& idx) {
        for(const auto& [path,size]:idx.files) {
            exact[lower(path)]=path;
            auto [it,unique]=names.emplace(lower(file_string(fs::path(wide(path)).filename())),path);
            if(!unique)it->second.clear();
        }
    }
    string find(const string& origin,const string& raw,bool markdown) const {
        auto text=markdown?decode_url(raw):raw;
        if(text.empty()||text.find(':')!=string::npos||text.starts_with("//"))return {};
        const bool rooted=text.starts_with('/');
        auto path=fs::path(wide(rooted?text.substr(1):text));
        auto lookup=[&](const fs::path& p) {
            auto it=exact.find(lower(file_string(p.lexically_normal())));
            return it==exact.end()?string{}:it->second;
        };
        if(!rooted&&(markdown||!path.has_parent_path()||text.starts_with('.'))) {
            auto adjacent=lookup(fs::path(wide(origin)).parent_path()/path);if(!adjacent.empty())return adjacent;
        }
        auto by_path=lookup(path);
        if(!by_path.empty()||markdown||rooted||path.has_parent_path())return by_path;
        auto name=names.find(lower(text));return name==names.end()?string{}:name->second;
    }
};
string encode_destination(const string& value,const Link& link) {
    constexpr char hex[]="0123456789ABCDEF";
    bool escaped=link.target.find('%')!=string::npos;
    string out;
    for(unsigned char c:value) {
        bool encode=c<32 || c=='#'||c=='%'||c=='?'||c=='<'||c=='>'||c=='['||c==']'||
                    ((c=='('||c==')')&&!link.angle) || (c==' '&&(!link.angle||escaped)) || (c>=128&&escaped);
        if(encode){out+='%';out+=hex[c>>4];out+=hex[c&15];}else out+=char(c);
    }
    return out;
}
std::vector<LinkEdits> plan_move_links(const Index& idx,const string& from,const string& to) {
    std::vector<LinkEdits> result;
    const auto new_dir=fs::path(wide(to)).parent_path();
    const bool moved_folder=fs::path(wide(from)).parent_path()!=new_dir;
    std::optional<AttachmentPaths> attachments;
    for(const auto& [origin,n]:idx.notes) {
        LinkEdits edits{origin==from?to:origin,n.revision,{}};
        const auto origin_dir=fs::path(wide(edits.path)).parent_path();
        for(const auto& link:n.links) {
            auto fragment=link.target.find('#');
            auto spelling=link.target.substr(0,fragment);
            while(!spelling.empty()&&!link.markdown&&std::isspace((unsigned char)spelling.back()))spelling.pop_back();
            if(spelling.empty())continue; // Local heading or block anchor.
            auto target=resolve_link(idx,origin,link);
            const bool incoming=target==from;
            if(!incoming && !(origin==from&&moved_folder))continue;
            if(target.empty()) {
                if(!attachments)attachments.emplace(idx);
                target=attachments->find(origin,spelling,link.markdown);
                if(target.empty())continue;
            }
            string dest=incoming?to:target;
            fs::path out=wide(dest);
            if(note_path(dest) && !note_path(link.markdown?decode_url(spelling):spelling))out.replace_extension();
            string replacement;
            if(link.markdown) {
                if(spelling.starts_with('/')) replacement="/"+file_string(out);
                else {
                    replacement=file_string((fs::path(L"root")/out).lexically_relative(fs::path(L"root")/origin_dir));
                    if(spelling.starts_with("./")&&!replacement.starts_with("../"))replacement="./"+replacement;
                }
                replacement=encode_destination(replacement,link);
            }else{
                if(dest.find('#')!=string::npos||dest.find("]]")!=string::npos)
                    fail("A wikilink cannot represent that file name. Choose a name without # or ]].");
                replacement=file_string(out);
                if(spelling.starts_with('/'))replacement="/"+replacement;
                else if(!out.has_parent_path() && !origin_dir.empty()) {
                    auto adjacent=idx.paths.find(lower(file_string(origin_dir/fs::path(wide(dest)))));
                    if(adjacent!=idx.paths.end()&&adjacent->second!=from)replacement="/"+replacement;
                }
            }
            if(replacement!=spelling)edits.changes.push_back({link.start,spelling.size(),std::move(replacement)});
        }
        if(!edits.changes.empty())result.push_back(std::move(edits));
    }
    return result;
}
void rename_locked(HANDLE file,const fs::path& dst) {
    auto native=dst;native.make_preferred();
    const auto& name=native.native();
    auto n=static_cast<DWORD>(name.size()*sizeof(wchar_t));
    std::vector<unsigned char> bytes(offsetof(FILE_RENAME_INFO,FileName)+n+sizeof(wchar_t),0);
    auto* info=reinterpret_cast<FILE_RENAME_INFO*>(bytes.data());
    info->FileNameLength=n;std::memcpy(info->FileName,name.data(),n);
    if(!SetFileInformationByHandle(file,FileRenameInfo,info,static_cast<DWORD>(bytes.size())))
        fail_os("Cannot move the checked file. Check for an existing destination");
}
HANDLE pin_for_move(const fs::path& path) {
    auto h=CreateFileW(path.c_str(),GENERIC_READ|DELETE,FILE_SHARE_READ,nullptr,OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT|FILE_FLAG_OPEN_NO_RECALL|FILE_FLAG_SEQUENTIAL_SCAN,nullptr);
    if(h==INVALID_HANDLE_VALUE)fail_os("Cannot lock the current file revision");
    return h;
}
string commit_link_edits(const fs::path& root,const LinkEdits& edits) {
    auto rel=native_relative(edits.path);ParentLocks parents(root,rel.parent_path(),false);
    auto full=guarded_path(root,edits.path,true);
    Handle file(pin_for_move(full));auto original=read_handle(file.value);
    if(hash_bytes(original)!=edits.revision)fail("The referring note changed during the move.");
    string rewritten;
    size_t pos=0;
    for(const auto& edit:edits.changes) {
        if(edit.offset<pos||edit.offset+edit.length>original.size())fail("The planned link offsets no longer match.");
        rewritten.append(original,pos,edit.offset-pos);rewritten+=edit.replacement;pos=edit.offset+edit.length;
    }
    rewritten.append(original,pos,string::npos);validate_text(rewritten);
    save_version(root,edits.path,original);
    auto token=unique_token();
    auto recovery=native_relative(string(trash_prefix)+token+"/"+edits.path);
    ParentLocks rec(root,recovery.parent_path(),true);
    auto temp=full.parent_path()/wide(".iabrain-"+token+".tmp");
    publish(temp,rewritten,false);
    bool displaced=false;
    try {
        // The open file denies write and delete sharing. Move that exact object,
        // then publish without overwrite if an external editor created the path.
        rename_locked(file.value,root/recovery);displaced=true;
        if(!MoveFileExW(temp.c_str(),full.c_str(),MOVEFILE_WRITE_THROUGH))fail_os("Cannot install the revised links");
        FILE_DISPOSITION_INFO remove{TRUE};
        SetFileInformationByHandle(file.value,FileDispositionInfo,&remove,sizeof(remove));
    }catch(...) {
        if(displaced)try{rename_locked(file.value,full);}catch(...){} // Still recoverable in Trash.
        DeleteFileW(temp.c_str());throw;
    }
    file.close();rec.held.clear();
    auto stop=root/L".trash"/L"IA Brain V1";
    auto parent=(root/recovery).parent_path();
    while(parent!=stop && RemoveDirectoryW(parent.c_str()))
        parent=parent.parent_path();
    return rewritten;
}
json request(Index& idx,const string& action,const json& a) {
    for(auto key:{"path","newPath","trashPath"}) {
        auto it=a.find(key);
        if(it!=a.end() && it->is_string() && protected_topic_path(wide(it->get_ref<const string&>())) &&
           (idx.curated || curated_vault(idx.root))) fail("This path is excluded by the vault profile.");
    }
    if(action=="list" || action=="refresh") return listing(idx);
    if(action=="search") return search(idx,a);
    if(action=="related") return related(idx,a);
    if(action=="graph") return graph(idx);
    if(action=="trash.list") return trash_list(idx);
    if(action=="history.list") return versions(idx.root,editable(a,"path"));
    if(action=="history.read") {
        auto raw=load_version(idx.root,editable(a,"path"),string_field(a,"id"));
        return {{"content",without_bom(raw)},{"revision",hash_bytes(raw)}};
    }
    if(action=="resolve") {
        auto from=normalize_path(string_field(a,"path")),target=string_field(a,"target");
        auto to=resolve_link(idx,from,{target,a.value("markdown",false)});
        return {{"path",to.empty()?json(nullptr):json(to)},{"target",target}};
    }
    const bool doc=action=="document.read" || action=="document.write";
    string cmd=action;
    if(action=="history.restore") cmd="save";
    if(action=="document.read") cmd="read";
    if(action=="document.write") {
        if(!a.contains("revision")) fail("Supply null to create or a file revision to update.");
        cmd=a["revision"].is_null()?"create":"save";
    }
    bool mutating=cmd=="create" || cmd=="save" || cmd=="trash" || cmd=="rename" || cmd=="mkdir" || cmd=="restore";
    if(cmd!="read" && !mutating) fail("Unknown vault command.");
    std::unique_ptr<MutationLock> lock;
    if(mutating) lock=std::make_unique<MutationLock>(idx.root);
    if(cmd=="restore") {
        string trashed=string_field(a,"trashPath");
        string original=restore_original(trashed);
        auto src_relative=native_relative(trashed),dst_relative=native_relative(original);
        ParentLocks src_parents(idx.root,src_relative.parent_path(),false),dst_parents(idx.root,dst_relative.parent_path(),true);
        auto src=idx.root/src_relative,dst=guarded_path(idx.root,original);
        check_component(src,true);
        Handle source(open_file(src,true));
        auto raw=read_handle(source.value);
        if(!MoveFileExW(src.c_str(),dst.c_str(),MOVEFILE_WRITE_THROUGH)) fail_os("Cannot restore note. Check for an existing destination");
        return read_result(idx,original,dst,raw);
    }
    if(cmd=="mkdir") {
        string p=normalize_path(string_field(a,"path"));
        auto rel=fs::path(wide(p)),full=guarded_path(idx.root,p);
        ParentLocks parents(idx.root,rel.parent_path(),true);
        if(!CreateDirectoryW(full.c_str(),nullptr)) fail_os("Cannot create folder");
        for(auto current=rel;!current.empty();current=current.parent_path()) idx.folders.insert(file_string(current));
        return {{"path",p}};
    }
    auto p=editable(a,"path");
    if(doc && note_path(p)) fail("Choose a .canvas or .base document.");
    if(cmd!="create") if(auto it=idx.paths.find(lower(p));it!=idx.paths.end() && lower(p)==lower(it->second)) p=it->second;
    auto rel=fs::path(wide(p));
    ParentLocks parents(idx.root,rel.parent_path(),cmd=="create");
    auto full=guarded_path(idx.root,p);
    if(cmd=="create") {
        auto content=a.value("content",""s);
        validate_document(p,content);
        publish(full,content,false);
        return read_result(idx,p,full,content);
    }
    bool moving=cmd=="rename"||cmd=="trash";
    Handle file(moving?pin_for_move(full):open_file(full,mutating));
    auto original=read_handle(file.value);
    if(cmd=="read") return read_result(idx,p,full,original);
    check_revision(original,a);
    if(cmd=="save") {
        string raw=action=="history.restore"
            ? load_version(idx.root,p,string_field(a,"id"))
            : encode_edit(string_field(a,"content"),original);
        validate_document(p,without_bom(raw));
        if(raw!=original) { save_version(idx.root,p,original); publish(full,raw,true); }
        return read_result(idx,p,full,raw);
    }
    string destination;
    if(cmd=="trash") destination=string(trash_prefix)+unique_token()+"/"+p;
    else {
        destination=editable(a,"newPath");
        auto old_ext=lower(file_string(rel.extension()));
        auto new_ext=lower(file_string(fs::path(wide(destination)).extension()));
        if(old_ext!=new_ext && !(note_path(p)&&note_path(destination))) fail("Keep the document type when renaming.");
        if(destination==p) return read_result(idx,p,full,original);
    }
    const fs::path dst_relative=native_relative(destination),dst=idx.root/dst_relative;
    ParentLocks dst_parents(idx.root,dst_relative.parent_path(),true);
    check_component(dst,false);
    bool preserve=cmd=="rename" && note_path(p) && lower(p)!=lower(destination);
    bool update_links=cmd=="rename" && note_path(p) &&
        (a.value("updateLinks",false)||json::parse(profile_info(idx.root)).value("updateLinks",false));
    std::vector<LinkEdits> edits;
    if(update_links) {
        rescan(idx,true);
        edits=plan_move_links(idx,p,destination);
    }
    Redirects previous;
    if(preserve) {
        if(fs::exists(dst)) fail("A file with that name already exists.");
        load_redirects(idx);
        if(!idx.redirect_error.empty()) fail(idx.redirect_error);
        previous=idx.redirects;
        auto updated=previous;
        auto note=parse_note(p,original);
        note.aliases.push_back(note.title);
        updated[p]={destination,std::move(note.aliases)};
        // Publish the navigation record first. A still-present file always wins over a redirect
        // if the machine shuts down before the filesystem rename completes.
        write_redirects(idx,updated);
        idx.redirects=std::move(updated);
    }
    try {rename_locked(file.value,dst);}
    catch(...) {
        if(preserve) {write_redirects(idx,previous);idx.redirects=std::move(previous);}
        throw;
    }
    file.close();
    idx.files.erase(p); idx.notes.erase(p);
    if(cmd=="trash") {
        relink(idx);
        return {{"trashed",p},{"trashPath",destination}};
    }
    // A failed history move leaves copies under their previous path. The note has already moved.
    try {rename_history(idx.root,p,destination);} catch(const std::exception&) {}
    if(!update_links)return read_result(idx,destination,dst,original);
    json report={{"files",0},{"links",0},{"skipped",json::array()},{"uninspected",idx.skipped}};
    record(idx,destination,dst,original,false);
    for(const auto& plan:edits) {
        try {
            auto changed=commit_link_edits(idx.root,plan);
            record(idx,plan.path,idx.root/native_relative(plan.path),changed,false);
            if(plan.path==destination)original=std::move(changed);
            report["files"]=report["files"].get<size_t>()+1;
            report["links"]=report["links"].get<size_t>()+plan.changes.size();
        }catch(const std::exception& e) {
            report["skipped"].push_back({{"path",plan.path},{"reason",e.what()}});
        }
    }
    relink(idx);
    auto result=read_result(idx,destination,dst,original);
    result["linkUpdate"]=std::move(report);
    return result;
}
}
std::filesystem::path safe_vault_path(const fs::path& root,const std::string& relative) {
    auto base=vault_root(root);
    if(protected_topic_path(wide(relative))&&curated_vault(base))fail("This path is excluded by the vault profile.");
    return guarded_path(base,relative);
}
std::string vault_request(const fs::path& root,const string& command,const string& payload_json) {
    const auto payload=payload_json.empty()?json::object():json::parse(payload_json);
    if(!payload.is_object()) fail("The request must be a JSON object.");
    static std::mutex state_mutex;
    static Index index;
    std::lock_guard guard(state_mutex);
    auto resolved=vault_root(root);
    bool changed_root=index.root!=resolved;
    if(changed_root) {
        index=Index{};index.root=resolved;
        index.watch=std::make_unique<Index::Watch>();
        index.watch->handle=FindFirstChangeNotificationW(resolved.c_str(),TRUE,FILE_NOTIFY_CHANGE_FILE_NAME|
            FILE_NOTIFY_CHANGE_DIR_NAME|FILE_NOTIFY_CHANGE_SIZE|FILE_NOTIFY_CHANGE_LAST_WRITE);
    }
    bool aggregate=command=="list" || command=="search" || command=="graph" || command=="related";
    bool due=false;
    if(aggregate && std::chrono::steady_clock::now()-index.last_scan>std::chrono::milliseconds(600)) {
        due=index.watch->handle==INVALID_HANDLE_VALUE || WaitForSingleObject(index.watch->handle,0)==WAIT_OBJECT_0;
    }
    if(changed_root || command=="refresh" || due) {
        if(index.watch->handle!=INVALID_HANDLE_VALUE && WaitForSingleObject(index.watch->handle,0)==WAIT_OBJECT_0)
            FindNextChangeNotification(index.watch->handle);
        rescan(index,command=="refresh");
    }
    return request(index,command,payload).dump();
}
}
