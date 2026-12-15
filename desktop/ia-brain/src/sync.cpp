#include "sync.hpp"
#include "host_util.hpp"
#include "profile.hpp"
#include <bcrypt.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <utility>

namespace brain {
namespace {
using W = std::wstring;
constexpr size_t maxFiles = 100000;
constexpr size_t maxPreviewRows = 500;
constexpr uintmax_t maxStateBytes = 48ull * 1024 * 1024;
constexpr DWORD dirFlags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;

[[noreturn]] void fail(const std::string& message) { throw std::runtime_error(message); }
[[noreturn]] void winError(const std::string& message, DWORD code = GetLastError()) {
    fail(message + " (Windows error " + std::to_string(code) + ").");
}
std::string nameOf(const fs::path& p) { return utf8(p.generic_wstring()); }
struct Handle {
    HANDLE h = INVALID_HANDLE_VALUE;
    Handle() = default;
    explicit Handle(HANDLE h_) : h(h_) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : h(std::exchange(other.h, INVALID_HANDLE_VALUE)) {}
    ~Handle() { close(); }
    void close() { if (h != INVALID_HANDLE_VALUE) CloseHandle(std::exchange(h, INVALID_HANDLE_VALUE)); }
};
struct Sha {
    BCRYPT_HASH_HANDLE h = nullptr;
    static BCRYPT_ALG_HANDLE provider() {
        struct P {
            BCRYPT_ALG_HANDLE h{};
            P() { if (BCryptOpenAlgorithmProvider(&h, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) fail("Cannot initialize SHA-256."); }
            ~P() { BCryptCloseAlgorithmProvider(h, 0); }
        };
        static P p;
        return p.h;
    }
    Sha() { if (BCryptCreateHash(provider(), &h, nullptr, 0, nullptr, 0, 0) < 0) fail("Cannot initialize a sync hash."); }
    Sha(const Sha&) = delete;
    ~Sha() { if (h) BCryptDestroyHash(h); }
    void add(const void* bytes, size_t len) {
        auto p = static_cast<const unsigned char*>(bytes);
        while (len) {
            auto n = static_cast<ULONG>(std::min<size_t>(len, 1u << 28));
            if (BCryptHashData(h, const_cast<PUCHAR>(p), n, 0) < 0) fail("Cannot hash the sync data.");
            p += n;
            len -= n;
        }
    }
    void field(const std::string& s) {
        uint64_t n = s.size(); add(&n, sizeof(n)); add(s.data(), s.size());
    }
    static std::string hex(const unsigned char* b, size_t n) {
        const char chars[] = "0123456789abcdef";
        std::string result; result.reserve(n * 2);
        for (size_t i = 0; i < n; ++i) { result += chars[b[i] >> 4]; result += chars[b[i] & 15]; }
        return result;
    }
    std::string finish() {
        unsigned char b[32];
        if (BCryptFinishHash(h, b, sizeof(b), 0) < 0) fail("Cannot complete the sync hash.");
        return hex(b, sizeof(b));
    }
};
std::string nonce() {
    unsigned char bytes[12];
    if (BCryptGenRandom(nullptr, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) fail("Cannot allocate a sync identifier.");
    return Sha::hex(bytes, sizeof(bytes));
}
struct Less {
    bool operator()(const W& a, const W& b) const {
        return CompareStringOrdinal(a.data(), static_cast<int>(a.size()), b.data(), static_cast<int>(b.size()), TRUE) == CSTR_LESS_THAN;
    }
};
bool equal(const W& a, const W& b) { return !Less{}(a,b) && !Less{}(b,a); }
void safeHandle(HANDLE h, bool directory, const fs::path& path) {
    FILE_ATTRIBUTE_TAG_INFO tag{};
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, sizeof(tag))) winError("Cannot inspect " + nameOf(path));
    auto attrs = tag.FileAttributes;
    auto availability=storage::classify(attrs,tag.ReparseTag);
    if (availability==storage::Availability::blocked)
        fail("Sync stopped at a link or junction: " + nameOf(path));
    if (availability==storage::Availability::needsDownload)
        fail("A synced item is offline. Make it available on this device and preview again: " + nameOf(path));
    if (bool(attrs & FILE_ATTRIBUTE_DIRECTORY) != directory) fail("File/folder mismatch: " + nameOf(path));
}
Handle openDir(const fs::path& path) {
    Handle h(CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, dirFlags, nullptr));
    if (h.h == INVALID_HANDLE_VALUE) winError("Folder unavailable. Check the drive, share or sync client: " + nameOf(path));
    safeHandle(h.h, true, path);
    return h;
}
struct Dirs {
    std::vector<Handle> held;
    void pin(const fs::path& path) { held.push_back(openDir(path)); }
    void child(const fs::path& path, bool create) {
        if (create && !CreateDirectoryW(path.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS)
            winError("Cannot create the sync folder " + nameOf(path));
        pin(path);
    }
    void below(fs::path path, const fs::path& relative, bool create) {
        for (const auto& part : relative) {
            path /= part;
            child(path, create);
        }
    }
};
std::string fileId(HANDLE h) {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(h, &info)) winError("Cannot identify the selected folder");
    return std::to_string(info.dwVolumeSerialNumber) + "/" + std::to_string(info.nFileIndexHigh) + "/" + std::to_string(info.nFileIndexLow);
}
struct Root {
    fs::path shown, path;
    Dirs ancestors;
    std::vector<std::string> ids;
    std::string identity;
    explicit Root(const fs::path& input) {
        if (input.empty() || !input.is_absolute()) fail("Choose an existing sync folder.");
        shown = fs::absolute(input).lexically_normal();
        while(shown != shown.root_path() && shown.filename().empty()) shown = shown.parent_path();
        if(shown == shown.root_path()) fail("Choose a vault folder inside the drive.");
        // Lock each ancestor, including the volume/share root, against replacement.
        auto base = shown.root_path().wstring();
        auto raw = shown.wstring();
        if (raw.starts_with(L"\\\\?\\") || raw.starts_with(L"\\\\.\\")) fail("Choose a normal drive or network folder.");
        if (raw.starts_with(L"\\\\")) {
            auto host = raw.find(L'\\', 2), share = host == W::npos ? W::npos : raw.find(L'\\',host+1);
            if (share == W::npos || share+1 >= raw.size()) fail("Choose a vault directory within the network share.");
            base = raw.substr(0,share+1);
        }
        auto longName = [](const W& s) { return s.starts_with(L"\\\\") ? L"\\\\?\\UNC\\"+s.substr(2) : L"\\\\?\\"+s; };
        path = longName(raw);
        auto cur = fs::path(longName(base));
        auto pin = [&](const fs::path& p) {
            ancestors.pin(p); ids.push_back(fileId(ancestors.held.back().h));
        };
        pin(cur);
        const fs::path relative(raw.substr(base.size()));
        for (const auto& part : relative) { cur /= part; pin(cur); }
        auto h = ancestors.held.back().h;
        auto n = GetFinalPathNameByHandleW(h, nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
        W finalName(n, L'\0');
        if (!n || !GetFinalPathNameByHandleW(h, finalName.data(), n, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS)) finalName = raw;
        else if (auto end = finalName.find(L'\0'); end != W::npos) finalName.resize(end);
        if(!finalName.empty()) {
            W folded(finalName.size(), L'\0');
            if(LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, finalName.data(), static_cast<int>(finalName.size()), folded.data(), static_cast<int>(folded.size()), nullptr,nullptr,0))
                finalName=std::move(folded);
        }
        identity = utf8(finalName) + "|" + ids.back();
    }
};
bool inTree(const Root& a, const Root& b) {
    if (std::find(b.ids.begin(), b.ids.end(), a.ids.back()) != b.ids.end()) return true;
    auto ap = a.shown.begin(), bp = b.shown.begin();
    for (; ap != a.shown.end() && bp != b.shown.end(); ++ap, ++bp)
        if (!equal(ap->wstring(), bp->wstring())) return false;
    return ap == a.shown.end();
}
bool ignored(const W& s) {
    static const std::set<W,Less> ignoredDirs{L"graphify-out",L"node_modules",L"__pycache__",L"$RECYCLE.BIN",L"System Volume Information",L"userdata"};
    return s.empty() || s.front()==L'.' || s.front()==L'~' || ignoredDirs.contains(s);
}
bool eligible(const fs::path& rel) {
    // Positive file classes keep private configuration, executables, databases and caches outside the mirror.
    static const std::set<W,Less> extensions{L".md",L".markdown",L".canvas",L".base",L".txt",L".pdf",L".png",L".jpg",L".jpeg",L".gif",L".webp",L".bmp",L".svg",L".avif",L".ico",L".heic",L".mp3",L".m4a",L".wav",L".ogg",L".flac",L".mp4",L".webm",L".mov",L".mkv",L".csv",L".tsv",L".doc",L".docx",L".odt",L".xls",L".xlsx",L".ppt",L".pptx",L".epub",L".drawio",L".excalidraw"};
    return extensions.contains(rel.extension().wstring());
}
bool settingFile(const fs::path& rel) {
    static const std::set<W,Less> names{L".obsidian/bookmarks.json",L".obsidian/hotkeys.json",L".obsidian/appearance.json",L".obsidian/graph.json"};
    return names.contains(rel.generic_wstring());
}
bool atlasFile(const fs::path& rel) {
    static const std::set<W,Less> names{L"graphify-out/atlas.json",L"graphify-out/graph.json",L"graphify-out/app/positions.json"};
    return names.contains(rel.generic_wstring());
}
bool safeRelative(const fs::path& rel) {
    if(settingFile(rel)||atlasFile(rel)) return true;
    if (rel.empty() || rel.has_root_path() || !eligible(rel)) return false;
    size_t depth=0;
    for (const auto& part:rel) {
        W s=part.wstring();
        if (++depth > 96 || ignored(s) || s==L".." || s.back()==L'.' || s.back()==L' ' || s.find_first_of(L":<>\"|?*")!=W::npos) return false;
        for (auto c:s) if (c<32) return false;
        W base=s.substr(0,s.find(L'.'));
        static const std::set<W,Less> device{L"CON",L"NUL",L"AUX",L"PRN",L"CONOUT$",L"CONIN$",L"COM1",L"COM2",L"COM3",L"COM4",L"COM5",L"COM6",L"COM7",L"COM8",L"COM9",L"LPT1",L"LPT2",L"LPT3",L"LPT4",L"LPT5",L"LPT6",L"LPT7",L"LPT8",L"LPT9"};
        if (device.contains(base)) return false;
    }
    return true;
}
Handle openData(const fs::path& path, bool move = false) {
    Handle h(CreateFileW(path.c_str(),GENERIC_READ | (move ? DELETE : 0),FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT|FILE_FLAG_OPEN_NO_RECALL|FILE_FLAG_SEQUENTIAL_SCAN,nullptr));
    if(h.h == INVALID_HANDLE_VALUE) winError("File unavailable or being edited: "+nameOf(path));
    safeHandle(h.h,false,path);
    return h;
}
std::string hashStream(HANDLE h, HANDLE out = INVALID_HANDLE_VALUE) {
    std::array<unsigned char,65536> bytes;
    Sha sha; DWORD count;
    for (;;) {
        if(!ReadFile(h,bytes.data(),static_cast<DWORD>(bytes.size()),&count,nullptr)) winError("Could not read a file during sync");
        if(!count) break;
        sha.add(bytes.data(),count);
        if(out!=INVALID_HANDLE_VALUE) {
            DWORD wrote=0;
            if(!WriteFile(out,bytes.data(),count,&wrote,nullptr) || wrote!=count) winError("Could not stage the complete sync file");
        }
    }
    return sha.finish();
}
using Files = std::map<W,std::string,Less>;
using Names = std::set<W,Less>;
struct Scan { Files files; Names dirs; size_t ignoredCount=0; };
bool existsStrict(const fs::path& p);
void selectedFile(const Root& root,const fs::path& rel,Scan& out) {
    Dirs parents;auto current=root.path;
    for(const auto& part:rel.parent_path()) {
        current/=part;
        if(!existsStrict(current))return;
        parents.pin(current);
    }
    auto path=root.path/rel;
    if(!existsStrict(path))return;
    auto h=openData(path);
    if(out.files.size()>=maxFiles || !out.files.emplace(rel.generic_wstring(),hashStream(h.h)).second)
        fail("Too many files or colliding names in selected folders.");
}
void visit(const Root& root, const fs::path& rel, Scan& out,bool settings,bool atlas,bool protect) {
    if (std::distance(rel.begin(),rel.end())>96) fail("The vault contains folders more than 96 levels deep.");
    auto directory=root.path/rel;
    auto pin=openDir(directory);
    for(const auto& entry:fs::directory_iterator(directory)) {
        auto name=entry.path().filename().wstring();
        if(protect&&protected_topic_path((rel/name).generic_wstring())) {++out.ignoredCount;continue;}
        if(rel.empty() && equal(name,L".obsidian") && settings) {
            for(auto filename:{L"bookmarks.json",L"hotkeys.json",L"appearance.json",L"graph.json"})
                selectedFile(root,fs::path(name)/filename,out);
            continue;
        }
        if(rel.empty() && equal(name,L"graphify-out") && atlas) {
            selectedFile(root,fs::path(name)/L"atlas.json",out);
            selectedFile(root,fs::path(name)/L"graph.json",out);
            selectedFile(root,fs::path(name)/L"app"/L"positions.json",out);
            continue;
        }
        if(ignored(name)) {++out.ignoredCount;continue;}
        auto child=rel/name;
        DWORD a=GetFileAttributesW(entry.path().c_str());
        if(a==INVALID_FILE_ATTRIBUTES) winError("A folder changed during preview. Retry sync");
        if(a&FILE_ATTRIBUTE_DIRECTORY) {
            if(out.dirs.size()>=maxFiles || !out.dirs.insert(child.generic_wstring()).second) fail("Too many folders or colliding file names.");
            visit(root,child,out,settings,atlas,protect);
        } else if(eligible(child)) {
            if(!safeRelative(child)) fail("A filename cannot be safely synced: "+nameOf(child));
            if(out.files.size()>=maxFiles) fail("A sync folder exceeds 100,000 eligible files.");
            auto h=openData(entry.path());
            if(!out.files.emplace(child.generic_wstring(),hashStream(h.h)).second) fail("Case-sensitive names collide: "+nameOf(child));
        } else ++out.ignoredCount;
    }
}
std::string at(const Files& files, const W& key) {
    auto it=files.find(key); return it==files.end()?std::string{}:it->second;
}
bool validHash(const std::string& s) {
    return s.size()==64 && std::all_of(s.begin(),s.end(),[](char c){return (c>='0'&&c<='9')||(c>='a'&&c<='f');});
}
struct State { uint64_t generation{}; Files files; };
const fs::path stateDir = fs::path(L".ia-brain")/L"sync";
bool existsStrict(const fs::path& p) {
    if(GetFileAttributesW(p.c_str())!=INVALID_FILE_ATTRIBUTES) return true;
    auto err=GetLastError();
    if(err==ERROR_FILE_NOT_FOUND || err==ERROR_PATH_NOT_FOUND) return false;
    winError("Cannot check "+nameOf(p),err);
}
std::optional<State> readState(const Root& r,const std::string& pair) {
    Dirs held; auto dir=r.path;
    for (auto& part:stateDir) {
        dir/=part;
        if(!existsStrict(dir)) return {};
        held.pin(dir);
    }
    auto p=dir/(wide(pair)+L".json");
    if(!existsStrict(p)) return {};
    auto h=openData(p);
    LARGE_INTEGER size{}; if(!GetFileSizeEx(h.h,&size) || size.QuadPart<=0 || size.QuadPart>maxStateBytes) fail("Sync checkpoint has an invalid size.");
    std::string content(static_cast<size_t>(size.QuadPart),'\0'); DWORD got=0;
    if(!ReadFile(h.h,content.data(),static_cast<DWORD>(content.size()),&got,nullptr) || got!=content.size()) fail("Cannot read sync checkpoint.");
    auto j=json::parse(content);
    if(j.at("format")!=1 || j.at("pair")!=pair || !j.at("generation").is_number_unsigned() || !j.at("files").is_object() || j.at("files").size()>maxFiles) fail("Invalid sync checkpoint.");
    State s; s.generation=j.at("generation").get<uint64_t>();
    if(s.generation==std::numeric_limits<uint64_t>::max()) fail("Invalid sync checkpoint generation.");
    for(auto& [key,val]:j.at("files").items()) {
        auto pth=fs::path(wide(key)); auto digest=val.get<std::string>();
        if(!safeRelative(pth) || pth.generic_wstring()!=wide(key) || !validHash(digest) || !s.files.emplace(pth.generic_wstring(),digest).second) fail("Invalid entry in sync checkpoint.");
    }
    return s;
}
struct Pair {
    Root local, peer;
    std::string id;
    bool settings,atlas,protect;
    Pair(const fs::path& l,const fs::path& p,bool settings_,bool atlas_):local(l),peer(p),settings(settings_),atlas(atlas_),protect(curated_vault(local.path)||curated_vault(peer.path)) {
        if(inTree(local,peer)||inTree(peer,local)) fail("Choose two separate vault folders. A sync folder cannot be inside its partner.");
        Sha digest; digest.field(settings?"IA Brain folder sync 1 settings":"IA Brain folder sync 1");if(atlas)digest.field("atlas");digest.field(protect?"curated":"regular"); digest.field(std::min(local.identity,peer.identity));digest.field(std::max(local.identity,peer.identity));id=digest.finish();
    }
    const Root& side(int which) const { return which==0?local:peer; }
};
struct Op { int to; W dst; std::string prior; int from; W src; std::string incoming; };
struct Plan {
    std::vector<Op> preserve, writes, moves;
    Files next;
    json rows=json::array();
    std::string token;
    size_t count=0, conflicts=0, deleted=0;
    bool recovering=false, checkpoint=false;
    uint64_t generation{};
    size_t ignored=0;
    size_t noteCount[2]{};
    void describe(const W& name,const std::string& label,const W& sibling=L"") {
        ++count;
        if(rows.size()<maxPreviewRows) {
            json j{{"path",utf8(name)},{"action",label}};
            if(!sibling.empty())j["copy"]=utf8(sibling);
            rows.push_back(std::move(j));
        }
    }
};
W conflictPath(const W& file,const std::string& hash, const Scan (&scan)[2], const Files& base, const Names& reserved) {
    auto path=fs::path(file);
    if(settingFile(path)||atlasFile(path))
        path=fs::path(L"Sync conflicts")/(path.stem().wstring()+L".txt");
    for(unsigned i=0;i<10000;++i) {
        auto suffix=L" (sync conflict "+wide(hash.substr(0,12))+(i?L"-"+std::to_wstring(i):L"")+L")";
        auto stem=path.stem().wstring(),ext=path.extension().wstring();
        if(stem.size()+suffix.size()+ext.size()>240) {
            stem.resize(240-suffix.size()-ext.size());
            if(!stem.empty() && stem.back()>=0xd800 && stem.back()<=0xdbff) stem.pop_back();
        }
        auto name=(path.parent_path()/(stem+suffix+ext)).generic_wstring();
        const auto a=at(scan[0].files,name),b=at(scan[1].files,name),old=at(base,name);
        if(!reserved.contains(name)&&!scan[0].dirs.contains(name)&&!scan[1].dirs.contains(name)&&
           (a.empty()||a==hash)&&(b.empty()||b==hash)&&(old.empty()||old==hash))return name;
    }
    fail("Cannot allocate a conflict copy.");
}
Plan preview(const Pair& pair) {
    auto saved=readState(pair.local,pair.id), remote=readState(pair.peer,pair.id);
    bool matched=saved&&remote&&saved->generation==remote->generation;
    if(remote && (!saved||remote->generation>saved->generation)) saved=std::move(remote);
    else if(saved&&remote&&saved->generation==remote->generation&&saved->files!=remote->files) fail("The sync checkpoints disagree. Preserve both vaults and inspect their recovery folders.");
    State empty; auto& old=saved?*saved:empty;
    std::erase_if(old.files,[&](const auto& file){
        auto path=fs::path(file.first);
        return (pair.protect&&protected_topic_path(file.first))||(!pair.settings&&settingFile(path))||(!pair.atlas&&atlasFile(path));
    });
    Scan scan[2]; visit(pair.local,{},scan[0],pair.settings,pair.atlas,pair.protect);visit(pair.peer,{},scan[1],pair.settings,pair.atlas,pair.protect);
    Plan plan;plan.generation=old.generation;
    plan.ignored=scan[0].ignoredCount+scan[1].ignoredCount;
    plan.noteCount[0]=scan[0].files.size();plan.noteCount[1]=scan[1].files.size();
    auto hasDocuments=[](const Files& f){return std::any_of(f.begin(),f.end(),[](const auto& item){auto p=fs::path(item.first);return !settingFile(p)&&!atlasFile(p);});};
    bool hadContent=saved&&hasDocuments(old.files);
    bool localContent=hasDocuments(scan[0].files),peerContent=hasDocuments(scan[1].files);
    if(hadContent&&!localContent&&!peerContent) fail("Both previously synced folders are empty. Check the drive or cloud client before syncing.");
    plan.recovering=hadContent&&(!localContent||!peerContent);
    Names all,reserved;
    for(const auto& [k,_]:old.files)all.insert(k);
    for(auto& s:scan)for(auto& [k,_]:s.files)all.insert(k);
    if(all.size()>maxFiles)fail("Combined folders exceed 100,000 files.");
    Sha signature;signature.field("plan v1");signature.field(pair.id);signature.field(pair.local.identity);signature.field(std::to_string(old.generation));
    for(const auto& k:all) {
        auto l=at(scan[0].files,k),p=at(scan[1].files,k),b=at(old.files,k);
        signature.field(utf8(k));signature.field(l);signature.field(p);signature.field(b);
        if(scan[0].dirs.contains(k)||scan[1].dirs.contains(k))fail("A file and folder share the same path across the two vaults: "+utf8(k));
        if(l==p||l.empty()||p.empty()||l==b||p==b)continue;
        // Hash ordering is stable when the same pair is synced in reverse.
        int loser=l>p?0:1;
        const auto losing=loser==0?l:p;
        auto sibling=conflictPath(k,losing,scan,old.files,reserved);
        reserved.insert(sibling);plan.next[sibling]=losing;plan.next[k]=loser==0?p:l;
        for(int dest=0;dest<2;++dest)
            if(at(scan[dest].files,sibling).empty())plan.preserve.push_back({dest,sibling,"",loser,k,losing});
        plan.writes.push_back({loser,k,losing,1-loser,k,plan.next[k]});
        plan.describe(k,"Keep both versions",sibling);++plan.conflicts;
        signature.field(utf8(sibling));
    }
    for(const auto& k:all) {
        if(reserved.contains(k)||plan.next.contains(k)) continue;
        auto l=at(scan[0].files,k),p=at(scan[1].files,k),b=at(old.files,k);
        if(l==p) {if(!l.empty())plan.next[k]=l;continue;}
        int from;
        if(l.empty()||p.empty()) {
            int exists=l.empty()?1:0;
            auto surviving=exists==0?l:p;
            if(!plan.recovering && !b.empty() && surviving==b) {
                plan.moves.push_back({exists,k,surviving,-1,L"",""});
                plan.describe(k,exists==0?"Move local file to recovery":"Move peer file to recovery");++plan.deleted;continue;
            }
            from=exists;
        } else from=l==b?1:0;
        const auto& incoming=from==0?l:p;
        plan.writes.push_back({1-from,k,from==0?p:l,from,k,incoming});plan.next[k]=incoming;
        std::string label=from==0?"Copy to peer":"Copy to local";
        if(!b.empty()&&(l.empty()||p.empty())&&incoming!=b)label=from==0?"Keep local edit after peer deletion":"Keep peer edit after local deletion";
        plan.describe(k,label);
    }
    if(plan.next.size()>maxFiles) fail("Combined files and conflict copies exceed the checkpoint limit.");
    bool needsMarker=pair.atlas&&pair.protect&&plan.next.contains(L"graphify-out/atlas.json")&&
        (!curated_vault(pair.local.path)||!curated_vault(pair.peer.path));
    if(needsMarker)signature.field("install curated profile");
    plan.checkpoint=!matched||plan.next!=old.files||needsMarker;
    plan.token=signature.finish();
    return plan;
}
json checkpointBytes(const Pair& pair,const Plan& p) {
    json files=json::object();
    for(const auto& [name,hash]:p.next) files[utf8(name)]=hash;
    return {{"format",1},{"pair",pair.id},{"generation",p.generation+1},{"files",std::move(files)}};
}
struct PairLock {
    Dirs dirs;
    Handle guard;
    explicit PairLock(const Root& root) : guard() {
        dirs.below(root.path,stateDir,true);
        auto path=root.path/stateDir/L"write.lock";
        HANDLE h=CreateFileW(path.c_str(),GENERIC_READ|GENERIC_WRITE,0,nullptr,OPEN_ALWAYS,FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
        if(h==INVALID_HANDLE_VALUE)winError("Another sync is active, or the folder is read-only");
        guard.h=h;safeHandle(h,false,path);
    }
};
void renameHandle(HANDLE h,const fs::path& dst) {
    const auto& name=dst.native();
    auto n=static_cast<DWORD>(name.size()*sizeof(wchar_t));
    std::vector<unsigned char> bytes(offsetof(FILE_RENAME_INFO,FileName)+n+sizeof(wchar_t),0);
    auto* info=reinterpret_cast<FILE_RENAME_INFO*>(bytes.data());
    info->ReplaceIfExists=FALSE;info->RootDirectory=nullptr;info->FileNameLength=n;
    memcpy(info->FileName,name.data(),n);
    if(!SetFileInformationByHandle(h,FileRenameInfo,info,static_cast<DWORD>(bytes.size())))winError("Could not move a file without overwriting a newer copy: "+nameOf(dst));
}
void discardHandle(HANDLE h) {
    FILE_DISPOSITION_INFO info{TRUE};SetFileInformationByHandle(h,FileDispositionInfo,&info,sizeof(info));
}
fs::path native(const W& w) {
    auto p=fs::path(w);p.make_preferred();return p;
}
fs::path recovery(const std::string& tx,const W& rel) {
    return fs::path(L".trash")/L"IA Brain V1"/wide(tx)/native(rel);
}
void checkHash(HANDLE h,const std::string& expected,const fs::path& p) {
    if(hashStream(h)!=expected)fail("File changed since preview: "+nameOf(p)+". Preview sync again.");
}
void tidyRecovery(const Root& root, fs::path dir) {
    const fs::path stop=fs::path(L".trash")/L"IA Brain V1";
    // Remove only empty directories inside this transaction's recovery tree.
    while(dir!=stop && !dir.empty()) {
        try {
            Dirs parent;parent.below(root.path,dir.parent_path(),false);
            auto p=root.path/dir;
            if(storage::unusableExisting(p)||!RemoveDirectoryW(p.c_str()))break;
        } catch(const std::exception&) { break; }
        dir=dir.parent_path();
    }
}
void transfer(const Pair& pair,const Op& op,const std::string& tx) {
    auto& srcRoot=pair.side(op.from);auto& dstRoot=pair.side(op.to);
    auto source=native(op.src),dest=native(op.dst);
    Dirs sourceDirs,targetDirs;
    sourceDirs.below(srcRoot.path,source.parent_path(),false);
    targetDirs.below(dstRoot.path,dest.parent_path(),true);
    auto src=srcRoot.path/source,dst=dstRoot.path/dest;
    auto incoming=openData(src);
    const auto stagedPath=dst.parent_path()/(L".ia-brain-sync-"+wide(nonce())+L".tmp");
    Handle stage(CreateFileW(stagedPath.c_str(),GENERIC_WRITE|DELETE,FILE_SHARE_READ,nullptr,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,nullptr));
    if(stage.h==INVALID_HANDLE_VALUE)winError("Cannot stage a sync file: "+nameOf(dst));
    try {
        if(hashStream(incoming.h,stage.h)!=op.incoming)fail("Source changed since preview: "+nameOf(source));
        if(!FlushFileBuffers(stage.h))winError("Cannot flush the sync file");
        if(op.prior.empty()) {
            // Renaming the handle fails if another process just created the destination.
            renameHandle(stage.h,dst);
        } else {
            auto previous=openData(dst,true);
            checkHash(previous.h,op.prior,dest);
            auto backup=recovery(tx,op.dst);Dirs backups;
            backups.below(dstRoot.path,backup.parent_path(),true);
            renameHandle(previous.h,dstRoot.path/backup);
            try {renameHandle(stage.h,dst);}
            catch(...) {
                try{renameHandle(previous.h,dst);}catch(...){/* Previous bytes remain in visible vault recovery. */}
                throw;
            }
            discardHandle(previous.h);
            previous.close();backups.held.clear();tidyRecovery(dstRoot,backup.parent_path());
        }
    }catch(...) {
        discardHandle(stage.h);throw;
    }
}
void retire(const Pair& pair,const Op& op,const std::string& tx) {
    auto& root=pair.side(op.to);auto rel=native(op.dst);
    auto backup=recovery(tx,op.dst);
    // Check that the deleted source still is absent immediately before moving its partner.
    auto& other=pair.side(1-op.to);
    if(existsStrict(other.path/rel))fail("A deleted file has reappeared. Preview again: "+nameOf(rel));
    Dirs dirs,moveDirs;dirs.below(root.path,rel.parent_path(),false);moveDirs.below(root.path,backup.parent_path(),true);
    auto h=openData(root.path/rel,true);checkHash(h.h,op.prior,rel);
    renameHandle(h.h,root.path/backup);
}
json summary(const Pair& pair,const Plan& p) {
    return {{"local",nameOf(pair.local.shown)},{"peer",nameOf(pair.peer.shown)},{"localFiles",p.noteCount[0]},
            {"peerFiles",p.noteCount[1]},{"changes",p.count},{"conflicts",p.conflicts},{"deletes",p.deleted},
            {"emptyRecovery",p.recovering},{"ignored",p.ignored},{"items",p.rows},{"shown",p.rows.size()},
            {"needsCheckpoint",p.checkpoint},{"token",p.token}};
}
} // namespace

std::string sync_request(const fs::path& root,const fs::path& peer,const std::string& command,const std::string& payload) {
    const json args=json::parse(payload.empty()?"{}":payload);
    if(!args.is_object())fail("Invalid sync options.");
    if(command!="sync.preview"&&command!="sync.apply")fail("Unknown folder sync action.");
    Pair pair(root,peer,args.value("includeSettings",false),args.value("includeAtlas",false));
    if(command=="sync.preview")return summary(pair,preview(pair)).dump();
    const auto expected=args.value("token",std::string{});
    if(!validHash(expected))fail("Preview the sync changes before applying them.");
    PairLock local(pair.local),remote(pair.peer);
    auto plan=preview(pair);
    if(plan.token!=expected)fail("The vault, peer, or settings changed since preview. Preview again.");
    if(plan.deleted&&!args.value("confirmDeletes",false))fail("Review and confirm the moves to recovery before applying.");
    if(!plan.checkpoint && !plan.count) return json{{"applied",0},{"conflicts",0},{"deletes",0},{"recoveryPath",""}}.dump();
    auto state=checkpointBytes(pair,plan).dump();
    if(state.size()>maxStateBytes)fail("The sync checkpoint exceeds its size limit.");
    auto tx=nonce();
    for(const auto& op:plan.preserve)transfer(pair,op,tx);
    for(const auto& op:plan.writes)transfer(pair,op,tx);
    for(const auto& op:plan.moves)retire(pair,op,tx);
    if(pair.protect&&pair.atlas&&plan.next.contains(L"graphify-out/atlas.json")) {
        for(auto side:{&pair.local,&pair.peer}) {
            if(curated_vault(side->path))continue;
            auto mark=side->path/L".ia-brain"/L"curated-vault-v1";
            if(!existsStrict(mark))publish_bytes(mark,"IA Brain curated vault v1\n");
        }
    }
    // A durable new checkpoint is installed only after every transfer. If the
    // second write fails, retry from the higher generation on either side.
    auto rel=stateDir/(wide(pair.id)+L".json");
    publish_bytes(pair.local.path/rel,state);
    publish_bytes(pair.peer.path/rel,state);
    return json{{"applied",plan.count},{"conflicts",plan.conflicts},{"deletes",plan.deleted},
                {"recoveryPath",plan.deleted?".trash/IA Brain V1/"+tx:""}}.dump();
}
}
