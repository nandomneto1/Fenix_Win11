#include "retrieval.hpp"
#include "host_util.hpp"
#include <winsqlite/winsqlite3.h>
#include <algorithm>
#include <charconv>
#include <cmath>
#include <cctype>
#include <cwctype>
#include <map>
#include <set>
#include <sstream>
#include <unordered_map>
#include <unordered_set>
#include <iomanip>
#include <mutex>
#include <optional>
#include <bit>
#include <objbase.h>
#include <cstring>
#include <memory>
#pragma comment(lib,"winsqlite3.lib")
#pragma comment(lib,"normaliz.lib")

namespace brain {
namespace {
using std::string;
using Paths = std::vector<fs::path>;
struct Db {
    sqlite3* h=nullptr;
    std::optional<bool> reviewField,documentLinks;
    explicit Db(const fs::path& p,bool create=false){
        auto filename=utf8(p.wstring());
        int flags=create ? SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE : SQLITE_OPEN_READONLY;
        if(sqlite3_open_v2(filename.c_str(),&h,flags,nullptr)!=SQLITE_OK){
            string why=h?sqlite3_errmsg(h):"allocation failure";sqlite3_close(h);h=nullptr;
            throw std::runtime_error("Could not open retrieval index: "+why);
        }
        sqlite3_busy_timeout(h,2000);
        sqlite3_limit(h,SQLITE_LIMIT_LENGTH,32*1024*1024);
        if(!create) sqlite3_exec(h,"PRAGMA query_only=ON",nullptr,nullptr,nullptr);
    }
    Db(const Db&)=delete;
    ~Db(){sqlite3_close(h);}
    void run(const char* sql){if(sqlite3_exec(h,sql,nullptr,nullptr,nullptr)!=SQLITE_OK)throw std::runtime_error(sqlite3_errmsg(h));}
};
struct Stmt {
    sqlite3_stmt* h=nullptr;
    sqlite3* db;
    Stmt(Db& d,const char* sql):db(d.h){
        if(sqlite3_prepare_v2(db,sql,-1,&h,nullptr)!=SQLITE_OK)throw std::runtime_error(string("Retrieval query failed: ")+sqlite3_errmsg(db));
    }
    Stmt(const Stmt&)=delete;
    ~Stmt(){sqlite3_finalize(h);}
    void bind(int i,const string& s){if(sqlite3_bind_text(h,i,s.c_str(),static_cast<int>(s.size()),SQLITE_TRANSIENT)!=SQLITE_OK)throw std::runtime_error(sqlite3_errmsg(db));}
    void bind(int i,sqlite3_int64 x){if(sqlite3_bind_int64(h,i,x)!=SQLITE_OK)throw std::runtime_error(sqlite3_errmsg(db));}
    bool row(){int r=sqlite3_step(h);if(r==SQLITE_ROW)return true;if(r==SQLITE_DONE)return false;throw std::runtime_error(sqlite3_errmsg(db));}
    void reset(){sqlite3_reset(h);sqlite3_clear_bindings(h);}
    string str(int i)const{auto p=sqlite3_column_text(h,i);return p?string(reinterpret_cast<const char*>(p),sqlite3_column_bytes(h,i)):string();}
    sqlite3_int64 num(int i)const{return sqlite3_column_int64(h,i);}
};
string ascii_lower(string s){for(auto& c:s) if(c>='A'&&c<='Z')c=static_cast<char>(c+32);return s;}
bool excluded(const string& raw){
    string s=ascii_lower(raw);std::replace(s.begin(),s.end(),'\\','/');
    for(auto word:{"jammer","jamming","badusb","keystroke injection"})if(s.find(word)!=s.npos)return true;
    for(auto& c:s)if(c=='-'||c=='_'||c=='/')c=' ';
    for(auto phrase:{"radio interference","electromagnetic pulse","bad usb"})if(s.find(phrase)!=s.npos)return true;
    for(size_t at=s.find("emp");at!=s.npos;at=s.find("emp",at+1)){
        const auto alpha=[](char c){return std::isalnum(static_cast<unsigned char>(c))!=0;};
        if((!at||!alpha(s[at-1]))&&(at+3==s.size()||!alpha(s[at+3])))return true;
    }
    return false;
}
bool indexable_folder(const fs::path& p){
    auto n=ascii_lower(utf8(p.filename().wstring()));
    return !n.empty() && n.front()!='.' && n.front()!='_' && n!="archives" && n!="archive" && n!="backups" &&
           n!="graphify-out" && n!="node_modules" && n!="build" && n!="target" && n!="vendor" && n!="dist" && n!="third_party" && !excluded(n);
}
bool valid_rel(const string& raw){
    if(raw.empty()||raw.size()>8192||raw.find('\0')!=raw.npos||raw.find(':')!=raw.npos||raw.find('\\')!=raw.npos||excluded(raw))return false;
    auto p=fs::path(wide(raw));
    if(p.is_absolute()||p.has_root_path()||ascii_lower(utf8(p.extension().wstring()))!=".md")return false;
    if(p.filename().wstring().starts_with(L"."))return false;
    for(const auto& part:p.parent_path())if(!indexable_folder(part)||part=="..")return false;
    return true;
}
bool regular_safe(const fs::path& root,const fs::path& rel){
    fs::path at=root;
    for(auto& part:rel){at/=part;if(reparse(at))return false;}
    std::error_code ec;return fs::is_regular_file(at,ec);
}
bool eligible(const fs::path& root,const string& raw){
    return valid_rel(raw)&&regular_safe(root,fs::path(wide(raw)));
}
bool table(Db& d,const char* name){Stmt s(d,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");s.bind(1,string(name));return s.row();}
bool column(Db& d,const char* tableName,const char* col){Stmt s(d,"SELECT 1 FROM pragma_table_info(?) WHERE name=?");s.bind(1,string(tableName));s.bind(2,string(col));return s.row();}
string stamp(const fs::path& path){
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if(!GetFileAttributesExW(path.c_str(),GetFileExInfoStandard,&data))throw std::runtime_error("Cannot date the retrieval index.");
    ULARGE_INTEGER size{},ticks{};size.HighPart=data.nFileSizeHigh;size.LowPart=data.nFileSizeLow;ticks.HighPart=data.ftLastWriteTime.dwHighDateTime;ticks.LowPart=data.ftLastWriteTime.dwLowDateTime;
    constexpr auto epoch=116444736000000000ULL;
    return std::to_string(size.QuadPart)+":"+std::to_string(static_cast<long long>(ticks.QuadPart-epoch)*100);
}
string key(const string& value){
    auto s=wide(value);if(s.empty())return {};
    int n=NormalizeString(NormalizationD,s.data(),static_cast<int>(s.size()),nullptr,0);
    if(n>0){std::wstring folded(n,L'\0');int done=NormalizeString(NormalizationD,s.data(),static_cast<int>(s.size()),folded.data(),n);if(done>0){folded.resize(done);s=std::move(folded);}}
    std::wstring result;bool gap=false;
    for(wchar_t c:s){WORD typ=0;GetStringTypeW(CT_CTYPE3,&c,1,&typ); if(typ&C3_NONSPACING)continue;
        if(iswspace(c)){gap=!result.empty();continue;}if(gap){result+=L' ';gap=false;}result+=c;}
    while(!result.empty()&&(result.front()==L'"'||result.front()==L'\u201c'||result.front()==L'\u201d'))result.erase(0,1);
    while(!result.empty()&&(result.back()==L'"'||result.back()==L'\u201c'||result.back()==L'\u201d'||result.back()==L'?'||result.back()==L' '))result.pop_back();
    if(!result.empty()){std::wstring lowered(result.size()*2,L'\0');int done=LCMapStringEx(LOCALE_NAME_INVARIANT,LCMAP_LOWERCASE,result.data(),static_cast<int>(result.size()),lowered.data(),static_cast<int>(lowered.size()),nullptr,nullptr,0);if(done>0){lowered.resize(done);result=std::move(lowered);}}
    return utf8(result);
}
void sql_key(sqlite3_context* ctx,int,sqlite3_value** argv){
    try{auto* value=sqlite3_value_text(argv[0]);string k=value?key(reinterpret_cast<const char*>(value)):string();sqlite3_result_text(ctx,k.c_str(),static_cast<int>(k.size()),SQLITE_TRANSIENT);}catch(...){sqlite3_result_null(ctx);}
}
void sql_eligible_path(sqlite3_context* ctx,int,sqlite3_value** argv){
    try{
        auto* raw=sqlite3_value_text(argv[0]);
        sqlite3_result_int(ctx,raw&&valid_rel(reinterpret_cast<const char*>(raw)));
    }catch(...){sqlite3_result_int(ctx,0);}
}
std::vector<string> tokens(const string& query){
    std::vector<string> out;std::wstring word;const auto emit=[&]{if(!word.empty()){out.push_back(utf8(word));word.clear();}};
    auto q=wide(query);
    for(auto c:q){WORD t=0;GetStringTypeW(CT_CTYPE1,&c,1,&t);if((t&(C1_ALPHA|C1_DIGIT))||((c=='-'||c=='+')&&!word.empty()))word+=c;else emit();if(out.size()>=48)break;}emit();return out;
}
string match_expression(Db& db,const string& query){
    static const std::set<string> stop={"a","an","and","are","as","at","be","by","can","did","do","does","for","from","had","has","have","how","i","in","is","it","of","on","or","our","so","the","this","to","was","were","what","when","where","which","who","why","with","would","you","your"};
    auto words=tokens(query);std::set<string> terms;
    for(const auto& w:words)if(!stop.contains(ascii_lower(w))&&terms.size()<24)terms.insert(w);
    if(terms.empty())for(const auto& w:words)if(terms.size()<24)terms.insert(w);
    if(!terms.empty()&&table(db,"aliases")){
        Stmt alias(db,"SELECT DISTINCT label FROM aliases WHERE alias=? COLLATE NOCASE LIMIT 3");std::set<string> expanded;
        for(size_t i=0;i<words.size()&&expanded.size()<8;++i){string gram;for(size_t j=i;j<std::min(words.size(),i+4);++j){if(!gram.empty())gram+=' ';gram+=words[j];alias.bind(1,gram);while(alias.row()&&expanded.size()<8){auto label=alias.str(0);if(!label.empty()&&label.size()<400)expanded.insert(label);}alias.reset();}}
        terms.insert(expanded.begin(),expanded.end());
    }
    string expr;
    for(const auto& t:terms){if(!expr.empty())expr+=" OR ";expr+='"';for(char c:t){expr+=c;if(c=='"')expr+=c;}expr+='"';}
    return expr;
}
const fs::path imported=L"graphify-out/english-retrieval.sqlite", sparse=L"graphify-out/meaning-vectors.sqlite", local=L".ia-brain/retrieval/passages.sqlite";
const fs::path localSparse=L".ia-brain/retrieval/meaning.sqlite";
std::optional<fs::path> index_path(const fs::path& root,const json& req){
    auto which=req.value("index",string("auto"));
    if(which!="auto"&&which!="vault"&&which!="local")throw std::runtime_error("Unknown passage index.");
    if(which!="local"&&regular_safe(root,imported))return imported;
    if(which!="vault"&&regular_safe(root,local))return local;
    return {};
}
json get_passage(Db& db,const fs::path& root,sqlite3_int64 id){
    Stmt meta(db,"SELECT d.path,d.id FROM documents d JOIN passages p ON p.doc=d.id WHERE p.id=?");meta.bind(1,id);
    if(!meta.row()||!eligible(root,meta.str(0)))return nullptr;
    Stmt s(db,"SELECT d.path,d.title,p.line,p.section,substr(p.body,1,1050),d.area FROM documents d JOIN passages p ON p.doc=d.id WHERE p.id=?");s.bind(1,id);
    if(!s.row())return nullptr;
    json passage={{"path",s.str(0)},{"title",s.str(1)},{"line",s.num(2)},{"section",s.str(3)},{"text",s.str(4)},{"area",s.str(5)}};
    if(!db.reviewField.has_value())db.reviewField=column(db,"documents","state");
    if(*db.reviewField){
        Stmt review(db,"SELECT state FROM documents WHERE id=?");review.bind(1,meta.str(1));
        if(review.row()){
            string value=review.str(0);
            if(value.size()<=16384){auto parsed=json::parse(value,nullptr,false);if(!parsed.is_discarded())passage["source_review"]=std::move(parsed);}
        }
    }
    if(!db.documentLinks.has_value())db.documentLinks=column(db,"graph_links","confidence")&&column(db,"graph_links","record_id");
    if(*db.documentLinks){
        Stmt refs(db,"SELECT d.path,g.confidence,g.relation,g.record_id FROM graph_links g JOIN documents d ON d.id=g.target WHERE g.source=? ORDER BY CASE g.confidence WHEN 'EXTRACTED' THEN 0 ELSE 1 END,d.path");
        refs.bind(1,meta.str(1));auto links=json::array();
        while(links.size()<5&&refs.row())if(eligible(root,refs.str(0)))links.push_back({{"path",refs.str(0)},{"confidence",refs.str(1)},{"relation",refs.str(2)},{"record",refs.str(3)}});
        passage["documentary_links"]=std::move(links);
    }
    return passage;
}
json search(const fs::path& root,const json& req,const string& omit={}){
    auto idx=index_path(root,req);json result=json::array();
    if(!idx)return {{"method","unindexed"},{"results",result},{"message","Build the passage index to search this vault."}};
    string q=req.value("query",string{});if(q.size()>2400)throw std::runtime_error("Shorten the search to 600 characters.");
    Db db(root / *idx);sqlite3_create_function_v2(db.h,"brain_title_key",1,SQLITE_UTF8|SQLITE_DETERMINISTIC,nullptr,sql_key,nullptr,nullptr,nullptr);
    sqlite3_create_function_v2(db.h,"brain_eligible",1,SQLITE_UTF8|SQLITE_DETERMINISTIC,nullptr,sql_eligible_path,nullptr,nullptr,nullptr);
    int limit=std::clamp(req.value("limit",8),1,50);std::set<string> seen{omit},passages;
    auto take=[&](Stmt& rows,bool exact){
        while(result.size()<static_cast<size_t>(limit)&&rows.row()){
            auto item=get_passage(db,root,rows.num(0));if(item.is_null())continue;
            string p=item["path"],text=item["text"];if(seen.contains(p)||(!exact&&passages.contains(text)))continue;
            seen.insert(p);passages.insert(text);item["reason"]=exact?"Exact title":"BM25 passage";result.push_back(std::move(item));
        }
    };
    string phrase=match_expression(db,q);if(!phrase.empty()){
        Stmt titles(db,"SELECT (SELECT p.id FROM passages p WHERE p.doc=d.id ORDER BY (p.section='Summary') DESC,p.id LIMIT 1) FROM documents d WHERE CASE WHEN brain_eligible(d.path) THEN brain_title_key(d.title)=? ELSE 0 END ORDER BY instr('/'||lower(d.path),'/records/conversations/')>0,d.path");
        titles.bind(1,key(q));take(titles,true);
        Stmt fts(db,"SELECT rowid FROM lexical WHERE lexical MATCH ? ORDER BY bm25(lexical,5.0,0.5,1.6,1.0),rowid LIMIT 1000");fts.bind(1,phrase);take(fts,false);
    }
    return {{"method","FTS5 BM25"},{"index",*idx==imported?"vault":"local"},{"results",std::move(result)}};
}
json meaning(const fs::path& root,const json& req){
    string path=req.at("path");if(!eligible(root,path))throw std::runtime_error("Choose an eligible Markdown note in this vault.");
    string reason="No current meaning-vector index is available.";
    for(const auto& vectorFile:{localSparse,sparse})if(regular_safe(root,imported)&&regular_safe(root,vectorFile)){
        Db lex(root/imported),vec(root/vectorFile);Stmt generation(vec,"SELECT source_stamp FROM generation LIMIT 1");
        if(generation.row()&&generation.str(0)==stamp(root/imported)){
            Stmt self(lex,"SELECT id FROM documents WHERE path=?");self.bind(1,path);
            if(self.row()){
                Stmt candidates(vec,"SELECT t.source_id,SUM(a.weight*b.weight) AS similarity FROM notes origin JOIN features a ON a.note=origin.id JOIN features b ON b.feature=a.feature AND b.note<>origin.id JOIN notes t ON t.id=b.note WHERE origin.source_id=? GROUP BY b.note ORDER BY similarity DESC,t.source_id");
                candidates.bind(1,self.str(0));json out=json::array();
                Stmt passage(lex,"SELECT id FROM passages WHERE doc=? ORDER BY (section='Summary') DESC,id LIMIT 1");
                while(out.size()<static_cast<size_t>(std::clamp(req.value("limit",8),1,50))&&candidates.row()){
                    passage.bind(1,candidates.str(0));if(passage.row()){auto item=get_passage(lex,root,passage.num(0));if(!item.is_null()){item["score"]=sqlite3_column_double(candidates.h,1);item["reason"]="Curated meaning-vector similarity";out.push_back(std::move(item));}}passage.reset();
                }
                if(!out.empty())return {{"method","Curated meaning vectors"},{"results",std::move(out)}};
            }
            reason="This note has no eligible meaning-vector neighbors.";
        }else reason="The meaning-vector index is older than the passage index.";
    }
    json fallback=req;if(fallback.value("query",string{}).empty())fallback["query"]=utf8(fs::path(wide(path)).stem().wstring());
    auto result=search(root,fallback,path);result["message"]=reason+" Showing keyword matches.";return result;
}
struct Source {string path,stamp;};
std::vector<Source> inventory(const fs::path& root){
    std::vector<Source> files;
    auto opts=fs::directory_options::skip_permission_denied;
    for(auto it=fs::recursive_directory_iterator(root,opts);it!=fs::recursive_directory_iterator();++it){
        const auto p=it->path();if(reparse(p)){it.disable_recursion_pending();continue;}
        if(it->is_directory()){if(!indexable_folder(p))it.disable_recursion_pending();continue;}
        if(!it->is_regular_file())continue;
        string rel=utf8(p.lexically_relative(root).generic_wstring());
        if(valid_rel(rel))files.push_back({rel,stamp(p)});
        if(files.size()>200000)throw std::runtime_error("Choose a smaller vault for passage indexing.");
    }
    std::sort(files.begin(),files.end(),[](const auto& a,const auto& b){return a.path<b.path;});return files;
}
struct DirGuard {
    HANDLE h=INVALID_HANDLE_VALUE;
    explicit DirGuard(const fs::path& p){
        h=CreateFileW(p.c_str(),FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,nullptr,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
        FILE_ATTRIBUTE_TAG_INFO info{};
        if(h==INVALID_HANDLE_VALUE||!GetFileInformationByHandleEx(h,FileAttributeTagInfo,&info,sizeof(info))||storage::classify(info.FileAttributes,info.ReparseTag)!=storage::Availability::local||!(info.FileAttributes&FILE_ATTRIBUTE_DIRECTORY)){
            if(h!=INVALID_HANDLE_VALUE)CloseHandle(h);throw std::runtime_error("Retrieval needs a regular vault directory.");
        }
    }
    void close(){if(h!=INVALID_HANDLE_VALUE){CloseHandle(h);h=INVALID_HANDLE_VALUE;}}
    DirGuard(const DirGuard&)=delete;~DirGuard(){close();}
};
string trim(string s){auto a=s.find_first_not_of(" \t\r\n");if(a==s.npos)return {};return s.substr(a,s.find_last_not_of(" \t\r\n")-a+1);}
struct Passage{int line=1;string section,body;};
struct Document{string title,tags;std::vector<Passage> passages;};
Document parse_note(const string& rel,const string& text){
    Document doc{utf8(fs::path(wide(rel)).stem().wstring()),{},{}};
    std::istringstream in(text.starts_with("\xef\xbb\xbf")?text.substr(3):text);
    string line,section,body;int line_no=0,start=1;bool fm=false,titled=false;char fence=0;
    auto flush=[&]{if(!body.empty()){doc.passages.push_back({start,section,body});body.clear();}};
    while(std::getline(in,line)){
        ++line_no;if(!line.empty()&&line.back()=='\r')line.pop_back();
        string t=trim(line);
        if(line_no==1&&t=="---"){fm=true;continue;}
        if(fm&&(t=="---"||t=="...")){flush();fm=false;section.clear();continue;}
        if(fm){
            auto sep=t.find(':');if(sep==t.npos)continue;
            string prop=ascii_lower(trim(t.substr(0,sep))),value=trim(t.substr(sep+1));
            if(prop=="title"&&!value.empty()){doc.title=value;titled=true;}
            if(prop=="tags"||prop=="keywords"||prop=="aliases")doc.tags+=" "+value;
            if(prop=="description"||prop=="summary"){section="Summary";start=line_no;body=value;flush();}
            continue;
        }
        if(t.starts_with("```")||t.starts_with("~~~")){if(!fence)fence=t.front();else if(fence==t.front())fence=0;continue;}
        if(!fence&&line.starts_with("#")){
            auto n=line.find_first_not_of('#');
            if(n!=string::npos&&n<=6&&n<line.size()&&line[n]==' '){
                flush();section=trim(line.substr(n));if(n==1&&!titled){doc.title=section;titled=true;}continue;
            }
        }
        if(t.empty()){if(body.size()>650)flush();continue;}
        if(body.size()+t.size()>1150)flush();
        for(size_t cursor=0;cursor<t.size();){
            size_t end=std::min(cursor+1100,t.size());
            while(end<t.size()&&(static_cast<unsigned char>(t[end])&0xc0)==0x80)--end;
            if(end==cursor)throw std::runtime_error("Invalid UTF-8 note.");
            if(body.empty())start=line_no;else body+=' ';
            body.append(t,cursor,end-cursor);cursor=end;
            if(cursor<t.size())flush();
        }
    }
    flush();if(doc.passages.empty())doc.passages.push_back({1,section,doc.title});return doc;
}
struct TempDb {
    fs::path path;
    explicit TempDb(const fs::path& dir){
        GUID id{};if(FAILED(CoCreateGuid(&id)))throw std::runtime_error("Cannot allocate a temporary database name.");
        wchar_t guid[40]{};StringFromGUID2(id,guid,40);path=dir/(std::wstring(L".build-")+guid+L".sqlite");
        HANDLE h=CreateFileW(path.c_str(),GENERIC_WRITE,0,nullptr,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,nullptr);if(h==INVALID_HANDLE_VALUE)throw std::runtime_error("Cannot create the passage index.");CloseHandle(h);
    }
    ~TempDb(){if(!path.empty()){DeleteFileW(path.c_str());DeleteFileW((path.wstring()+L"-journal").c_str());}}
};
json rebuild(const fs::path& root){
    DirGuard rootGuard(root);auto app=root/L".ia-brain";fs::create_directory(app);DirGuard appGuard(app);
    auto dir=app/L"retrieval";fs::create_directory(dir);DirGuard dirGuard(dir);
    const fs::path output=root/local;if(reparse(output))throw std::runtime_error("The retrieval index path is a link.");
    TempDb temp(dir);size_t docs=0,passages=0,skipped=0;auto files=inventory(root);
    {
        Db db(temp.path,true);db.run("PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; CREATE TABLE documents(id TEXT PRIMARY KEY,path TEXT UNIQUE,title TEXT,area TEXT,stamp TEXT);CREATE TABLE passages(id INTEGER PRIMARY KEY,doc TEXT,line INTEGER,section TEXT,body TEXT);CREATE INDEX passage_doc ON passages(doc);CREATE VIRTUAL TABLE lexical USING fts5(title,area,section,body,tokenize='porter unicode61 remove_diacritics 2');");
        Stmt insertDoc(db,"INSERT INTO documents VALUES(?,?,?,?,?)"),insertPass(db,"INSERT INTO passages(doc,line,section,body) VALUES(?,?,?,?)"),insertFts(db,"INSERT INTO lexical(rowid,title,area,section,body) VALUES(?,?,?,?,?)");
        for(const auto& file:files){
            auto rel=fs::path(wide(file.path)),p=root/rel;Document note;
            try{
                if(!regular_safe(root,rel)||fs::file_size(p)>32ull*1024*1024){++skipped;continue;}
                auto text=read_small(p,32ull*1024*1024);if(text.find('\0')!=text.npos||(!text.empty()&&!MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),nullptr,0))){++skipped;continue;}
                note=parse_note(file.path,text);
                if(stamp(p)!=file.stamp){++skipped;continue;}
            }catch(const fs::filesystem_error&){++skipped;continue;}
            const auto area=utf8(rel.parent_path().generic_wstring());
            insertDoc.bind(1,file.path);insertDoc.bind(2,file.path);insertDoc.bind(3,note.title);insertDoc.bind(4,area);insertDoc.bind(5,file.stamp);insertDoc.row();insertDoc.reset();++docs;
            for(const auto& psg:note.passages){
                insertPass.bind(1,file.path);insertPass.bind(2,psg.line);insertPass.bind(3,psg.section);insertPass.bind(4,psg.body);insertPass.row();insertPass.reset();
                insertFts.bind(1,sqlite3_last_insert_rowid(db.h));insertFts.bind(2,note.title);insertFts.bind(3,area+" "+note.tags);insertFts.bind(4,psg.section);insertFts.bind(5,psg.body);insertFts.row();insertFts.reset();++passages;
            }
        }
        db.run("COMMIT");Stmt check(db,"PRAGMA quick_check");if(!check.row()||check.str(0)!="ok")throw std::runtime_error("Passage index verification failed.");
    }
    if(!MoveFileExW(temp.path.c_str(),output.c_str(),MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH))throw std::runtime_error("Cannot publish the passage index. The previous index is available.");
    temp.path.clear();return {{"index","local"},{"documents",docs},{"passages",passages},{"skipped",skipped}};
}
json rebuild_meaning(const fs::path& root){
    if(!regular_safe(root,imported))throw std::runtime_error("This vault needs an imported passage index containing curated meaning links.");
    auto snapshot=stamp(root/imported);Db lex(root/imported);
    if(!table(lex,"graph_links"))throw std::runtime_error("The imported index has no curated graph links.");
    std::unordered_set<string> allowed;
    Stmt docs(lex,"SELECT id,path FROM documents");
    while(docs.row()){
        auto p=docs.str(1);auto lower="/"+ascii_lower(p);if(lower.find("/records/")!=lower.npos||lower.find("/documentary records/")!=lower.npos||lower.find("/technical excerpts/")!=lower.npos)continue;
        if(eligible(root,p))allowed.insert(docs.str(0));
    }
    std::map<string,std::set<string>> neighbors;
    Stmt links(lex,"SELECT source,target FROM graph_links WHERE relation='related by meaning'");
    while(links.row()){auto a=links.str(0),b=links.str(1);if(a!=b&&allowed.contains(a)&&allowed.contains(b)){neighbors[a].insert(b);neighbors[b].insert(a);}}
    if(neighbors.empty())throw std::runtime_error("No eligible curated meaning links were found.");
    DirGuard rootGuard(root);auto app=root/L".ia-brain";fs::create_directory(app);DirGuard appGuard(app);auto dir=app/L"retrieval";fs::create_directory(dir);DirGuard dirGuard(dir);
    auto destination=root/localSparse;if(reparse(destination))throw std::runtime_error("The meaning index path is a link.");TempDb temp(dir);size_t pairs=0;
    {
        Db out(temp.path,true);out.run("BEGIN IMMEDIATE;CREATE TABLE generation(source_stamp TEXT);CREATE TABLE notes(id INTEGER PRIMARY KEY,source_id TEXT UNIQUE);CREATE TABLE features(note INTEGER,feature INTEGER,weight REAL NOT NULL,PRIMARY KEY(note,feature)) WITHOUT ROWID;");
        Stmt gen(out,"INSERT INTO generation VALUES(?)");gen.bind(1,snapshot);gen.row();
        Stmt note(out,"INSERT INTO notes VALUES(?,?)"),feature(out,"INSERT INTO features VALUES(?,?,?)");std::map<string,int> ids;
        for(const auto& [k,unused]:neighbors){int id=static_cast<int>(ids.size()+1);ids.emplace(k,id);note.bind(1,id);note.bind(2,k);note.row();note.reset();}
        auto put=[&](int a,int b,double value){feature.bind(1,a);feature.bind(2,b);sqlite3_bind_double(feature.h,3,value);feature.row();feature.reset();};
        for(const auto& [key,adj]:neighbors){
            double sum=0;for(const auto& target:adj)sum+=1.0/neighbors.at(target).size();
            int a=ids.at(key);double scale=std::sqrt(2*sum);put(a,a,std::sqrt(.5));
            for(const auto& target:adj)put(a,ids.at(target),1.0/(std::sqrt(static_cast<double>(neighbors.at(target).size()))*scale));
            pairs+=adj.size();
        }
        out.run("CREATE INDEX by_feature ON features(feature,note,weight);COMMIT");
        Stmt check(out,"PRAGMA quick_check");if(!check.row()||check.str(0)!="ok")throw std::runtime_error("The rebuilt meaning index failed verification.");
    }
    if(snapshot!=stamp(root/imported))throw std::runtime_error("The imported index changed during refresh. Retry the operation.");
    if(!MoveFileExW(temp.path.c_str(),destination.c_str(),MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH))throw std::runtime_error("Cannot publish the meaning-vector index.");
    temp.path.clear();return {{"notes",neighbors.size()},{"pairs",pairs/2}};
}
json freshness(const fs::path& root,const json& req){
    auto idx=index_path(root,req);if(!idx)return {{"available",false}};
    Db db(root / *idx);bool app=*idx==local;Stmt rows(db,app?"SELECT path,stamp FROM documents":"SELECT path FROM documents");std::unordered_map<string,string> indexed;
    while(rows.row()){auto p=rows.str(0);if(valid_rel(p))indexed[p]=app?rows.str(1):string{};}
    auto stampTime=[](const string& s){auto colon=s.find(':');return colon==s.npos?0ll:std::stoll(s.substr(colon+1));};
    auto dbtime=stampTime(stamp(root / *idx));size_t added=0,modified=0;
    for(const auto& f:inventory(root)){auto it=indexed.find(f.path);if(it==indexed.end()){++added;continue;}if(app?it->second!=f.stamp:stampTime(f.stamp)>dbtime)++modified;indexed.erase(it);}
    return {{"available",true},{"index",app?"local":"vault"},{"new",added},{"changed",modified},{"missing",indexed.size()},{"precision",app?"Per-file timestamp and length":"File timestamps relative to the imported snapshot"}};
}
const fs::path smartDir=L".smart-env/smart_sources", blockDir=L".smart-env/smart_blocks", modelDir=L".smart-env/embedding_models";
struct Model {string name,fingerprint;int dims=0;};
string model_id(const json& v){
    nlohmann::ordered_json metadata;
    metadata["provider_key"]=v.value("provider_key",string{});
    metadata["model_key"]=v.value("model_key",string{});
    metadata["dimensions"]=v.value("dims",v.value("dimensions",0));
    metadata["max_tokens"]=v.value("max_tokens",0);
    if(auto p=v.find("semantic_profile");p!=v.end()&&p->is_object()&&p->contains("embedding_space_id"))metadata["embedding_space_id"]=p->at("embedding_space_id");
    const auto value=wide(metadata.dump());
    auto mix=[](uint32_t x){return std::rotl(x*0xcc9e2d51u,15)*0x1b873593u;};
    uint32_t h=0,tail=0;size_t i=0;
    for(;i+4<=value.size();i+=4){
        uint32_t x=0;for(int j=0;j<4;++j)x|=(static_cast<uint32_t>(value[i+j])&255u)<<(j*8);
        h=std::rotl(h^mix(x),13)*5+0xe6546b64u;
    }
    for(unsigned shift=0;i<value.size();++i,shift+=8)tail|=(static_cast<uint32_t>(value[i])&255u)<<shift;
    h^=mix(tail);h^=static_cast<uint32_t>(value.size());h^=h>>16;h*=0x85ebca6bu;h^=h>>13;h*=0xc2b2ae35u;h^=h>>16;
    string digits;do{digits.push_back("0123456789abcdefghijklmnopqrstuvwxyz"[h%36]);h/=36;}while(h);
    std::reverse(digits.begin(),digits.end());return "mf_"+digits;
}
bool shard_number(const fs::path& p,int& number){
    auto file=utf8(p.filename().wstring());if(file=="smart_sources.ajson"){number=0;return true;}
    if(!file.starts_with("smart_sources_")||!file.ends_with(".ajson"))return false;
    auto digits=file.substr(14,file.size()-20);if(digits.empty()||digits.size()>5)return false;
    int n=0;auto [at,ec]=std::from_chars(digits.data(),digits.data()+digits.size(),n);
    if(ec!=std::errc()||at!=digits.data()+digits.size()||n<=0)return false;number=n;return true;
}
std::vector<fs::path> shards(const fs::path& root){
    std::vector<std::pair<int,fs::path>> numbered;
    if(reparse(root/L".smart-env")||reparse(root/smartDir)||!fs::is_directory(root/smartDir))return {};
    for(const auto& f:fs::directory_iterator(root/smartDir)){int number;if(!reparse(f.path())&&f.is_regular_file()&&shard_number(f.path(),number))numbered.emplace_back(number,f.path());}
    std::sort(numbered.begin(),numbered.end());std::vector<fs::path> out;for(const auto& e:numbered)out.push_back(e.second);return out;
}
// Each AJSON key identifies its source. Discard excluded records before materializing their JSON value.
template <class Select,class Visit> void ajson(const fs::path& p,Select select,Visit visit){
    std::ifstream in(p,std::ios::binary);if(!in)throw std::runtime_error("Cannot open Smart Connections metadata.");
    while(in.peek()!=EOF){
        char c;while(in.get(c)&&std::isspace(static_cast<unsigned char>(c))){}
        if(!in)break;
        if(c!='"'){in.ignore((std::numeric_limits<std::streamsize>::max)(),'\n');continue;}
        string k(1,c);bool escape=false,closed=false;
        while(in.get(c)&&c!='\n'&&k.size()<16384){k+=c;if(!escape&&c=='"'){closed=true;break;}if(c=='\\')escape=!escape;else escape=false;}
        if(!closed){if(c!='\n')in.ignore((std::numeric_limits<std::streamsize>::max)(),'\n');continue;}
        auto parsed=json::parse(k,nullptr,false);if(!parsed.is_string()||!select(parsed.get_ref<const string&>())){in.ignore((std::numeric_limits<std::streamsize>::max)(),'\n');continue;}
        string rest;
        while(in.get(c)&&c!='\n'){if(rest.size()>=8*1024*1024)throw std::runtime_error("A Smart Connections record exceeds 8 MiB.");rest+=c;}
        rest=trim(std::move(rest));if(rest.empty()||rest[0]!=':')continue;
        rest.erase(0,1);if(!rest.empty()&&rest.back()==',')rest.pop_back();
        auto val=json::parse(rest,nullptr,false);if(!val.is_discarded())visit(parsed.get_ref<const string&>(),val);
    }
}
Model model_info(const fs::path& root){
    fs::path settings=L".smart-env/smart_env.json";Model model;
    if(!regular_safe(root,settings)||reparse(root/modelDir)||!fs::is_directory(root/modelDir))return model;
    auto cfg=json::parse(read_small(root/settings,4*1024*1024),nullptr,false);
    auto want=cfg.is_object()&&cfg.contains("embedding_models")&&cfg.at("embedding_models").is_object()?cfg.at("embedding_models").value("default_model_key",string{}):string{};
    if(want.empty())return model;
    for(const auto& f:fs::directory_iterator(root/modelDir)){
        if(reparse(f.path())||f.path().extension()!=L".ajson"||!f.is_regular_file())continue;
        ajson(f.path(),[&](const string& k){return k=="embedding_models:"+want;},[&](const string&,const json& v){
            if(v.is_null()){model={};return;}if(!v.is_object())return;
            model.name=v.value("model_key",string{});model.dims=v.value("dims",v.value("dimensions",0));model.fingerprint=model_id(v);});
    }return model;
}
bool vector_name(const string& s){return s.size()>3&&s.size()<40&&s.starts_with("mf_")&&std::all_of(s.begin()+3,s.end(),[](char c){return (c>='a'&&c<='z')||(c>='0'&&c<='9');});}
struct Ref {string file;int row=-1;int64_t at=0;};
Ref get_ref(const json& v,const string& fingerprint){
    Ref best;if(!v.is_object()||!v.contains("embedding")||!v["embedding"].is_object())return best;
    auto refs=v["embedding"].find("default");if(refs==v["embedding"].end()||!refs->is_object())return best;
    string readHash;
    if(v.contains("last_read")&&v["last_read"].is_object())readHash=v["last_read"].value("hash",string{});
    auto consider=[&](const json& r){if(!r.is_object())return;string name=r.value("file",string{});int row=r.value("file_i",-1);auto at=r.value("at",int64_t{0});auto hash=r.value("read_hash",string{});
        if(name==fingerprint&&vector_name(name)&&row>=0&&!hash.empty()&&(readHash.empty()||hash==readHash)&&at>=best.at)best={name,row,at};};
    if(refs->contains("file"))consider(*refs);else for(const auto& value:*refs)consider(value);
    return best;
}
struct Entry{Ref src;std::vector<std::pair<string,std::pair<int,Ref>>> blocks;};
struct SmartMap{std::map<string,Entry> rows;string version;Model model;};
void load_smart(const fs::path& root,SmartMap& data){
    auto files=shards(root);auto model=model_info(root);string id=utf8(root.wstring())+"|"+model.fingerprint+":"+std::to_string(model.dims);
    for(const auto& f:files)id+="|"+utf8(f.filename().wstring())+":"+stamp(f);
    if(data.version==id)return;
    SmartMap next;next.model=model;
    for(const auto& f:files){
        ajson(f,[&](const string& key){auto split=key.find(':');return split!=key.npos&&(key.substr(0,split)=="smart_sources"||key.substr(0,split)=="SmartSource"||key.substr(0,split)=="SmartNote")&&valid_rel(key.substr(split+1));},
            [&](const string& key,const json& val){auto path=key.substr(key.find(':')+1);if(!val.is_object()){next.rows.erase(path);return;}
                Entry item;item.src=get_ref(val,model.fingerprint);auto blocks=val.find("blocks_data");
                if(blocks!=val.end()&&blocks->is_object())for(auto it=blocks->begin();it!=blocks->end();++it){
                    auto ref=get_ref(it.value(),model.fingerprint);if(ref.row<0)continue;
                    int line=1;if(it.value().contains("lines")&&it.value()["lines"].is_array()&&!it.value()["lines"].empty()&&it.value()["lines"][0].is_number_integer())line=it.value()["lines"][0].get<int>()+1;
                    item.blocks.push_back({it.key(),{std::max(1,line),ref}});
                }
                next.rows[path]=std::move(item);
            });
    }
    for(const auto& f:files)if(id.find("|"+utf8(f.filename().wstring())+":"+stamp(f))==id.npos)throw std::runtime_error("Smart Connections changed while reading its cache. Try again.");
    next.version=std::move(id);data=std::move(next);
}
class FloatRows {
    std::ifstream in;std::uintmax_t rows;size_t dims;
public:
    FloatRows(const fs::path& path,int n):in(path,std::ios::binary),rows(fs::file_size(path)/(n*sizeof(float))),dims(n){
        if(!in||fs::file_size(path)%(dims*sizeof(float))!=0)throw std::runtime_error("Incompatible Smart Connections vector dimensions.");
    }
    bool read(int row,std::vector<float>& out){
        if(row<0||static_cast<uintmax_t>(row)>=rows)return false;out.resize(dims);in.clear();in.seekg(static_cast<std::streamoff>(row)*dims*sizeof(float));return !!in.read(reinterpret_cast<char*>(out.data()),static_cast<std::streamsize>(dims*sizeof(float)));
    }
};
double cosine(const std::vector<float>& a,const std::vector<float>& b){
    double dot=0,n1=0,n2=0;for(size_t i=0;i<a.size();++i){double x=a[i],y=b[i];dot+=x*y;n1+=x*x;n2+=y*y;}return n1&&n2?dot/std::sqrt(n1*n2):-2;
}
json smart(const fs::path& root,const json& req){
    string path=req.at("path");if(!eligible(root,path))throw std::runtime_error("Choose an eligible local Markdown note.");
    static SmartMap data;static std::mutex lock;std::lock_guard guard(lock);load_smart(root,data);
    json result={{"method","Smart Connections cached embeddings"},{"results",json::array()},{"model",data.model.name}};
    auto self=data.rows.find(path);if(self==data.rows.end()||self->second.src.row<0){result["message"]="The selected note has no current cached source embedding.";return result;}
    int dims=data.model.dims;auto anchor=self->second.src;
    if(dims<1||dims>8192||!regular_safe(root,smartDir/wide(anchor.file))){result["message"]="The model metadata or vector file is unavailable.";return result;}
    auto mode=req.value("scope",string("notes"));if(mode!="notes"&&mode!="blocks")throw std::runtime_error("Choose notes or blocks.");
    const bool blocks=mode=="blocks";auto file=(blocks?blockDir:smartDir)/wide(anchor.file);
    if(!regular_safe(root,file)){result["message"]="No matching cached block vectors.";return result;}
    const auto sourceStamp=stamp(root/smartDir/wide(anchor.file)),candidateStamp=stamp(root/file);
    FloatRows source(root/smartDir/wide(anchor.file),dims),target(root/file,dims);std::vector<float> a,b;
    if(!source.read(anchor.row,a))throw std::runtime_error("The anchor embedding is incomplete.");
    struct Hit{string path,section;int line;double score;};std::vector<Hit> hits;
    for(const auto& [p,entry]:data.rows){
        if(p==path||!eligible(root,p))continue;
        Hit best{p,"",1,-2};
        auto compare=[&](const Ref& ref,const string& section,int line){if(ref.file!=anchor.file||!target.read(ref.row,b))return;auto score=cosine(a,b);if(std::isfinite(score)&&score>best.score)best={p,section,line,score};};
        if(blocks)for(const auto& [sub,at]:entry.blocks)compare(at.second,sub,at.first);else compare(entry.src,"",1);
        if(best.score>-2)hits.push_back(std::move(best));
    }
    if(sourceStamp!=stamp(root/smartDir/wide(anchor.file))||candidateStamp!=stamp(root/file))throw std::runtime_error("Cached embeddings changed during the query. Try again.");
    size_t n=std::min(hits.size(),static_cast<size_t>(std::clamp(req.value("limit",8),1,50)));
    std::partial_sort(hits.begin(),hits.begin()+n,hits.end(),[](const Hit& x,const Hit& y){return x.score==y.score?x.path<y.path:x.score>y.score;});
    for(size_t i=0;i<n;++i){const auto& h=hits[i];result["results"].push_back({{"path",h.path},{"title",utf8(fs::path(wide(h.path)).stem().wstring())},{"line",h.line},{"section",h.section},{"score",h.score},{"reason",blocks?"Closest cached block":"Cached source cosine similarity"}});}
    result["dimensions"]=dims;result["fingerprint"]=anchor.file;result["compared"]=hits.size();result["message"]="Computed from the stored vectors for the anchor's embedding space.";return result;
}
#include "retrieval_embeddings.inc"
}
std::string retrieval_request(const fs::path& folder,const string& cmd,const string& payload){
    fs::path root=fs::canonical(folder);auto req=json::parse(payload.empty()?"{}":payload);if(!req.is_object())throw std::runtime_error("Invalid retrieval request.");
    if(cmd=="retrieval.status")return json{{"vault",regular_safe(root,imported)},{"local",regular_safe(root,local)},{"vectors",regular_safe(root,sparse)||regular_safe(root,localSparse)},{"smart",!shards(root).empty()},{"encoder",encoder_available()},{"embeddings",regular_safe(root,denseIndex)}}.dump();
    if(cmd=="retrieval.localNeighbors")return local_neighbors(root,req).dump();
    if(cmd=="retrieval.embeddingStart"||cmd=="retrieval.embeddingProgress"||cmd=="retrieval.embeddingCancel")return embedding_job(root,cmd,req).dump();
    if(cmd=="retrieval.search")return search(root,req).dump();
    if(cmd=="retrieval.related")return meaning(root,req).dump();
    if(cmd=="retrieval.smart")return smart(root,req).dump();
    if(cmd=="retrieval.rebuild")return rebuild(root).dump();
    if(cmd=="retrieval.refreshMeaning")return rebuild_meaning(root).dump();
    if(cmd=="retrieval.freshness")return freshness(root,req).dump();
    throw std::runtime_error("Unknown retrieval command.");
}
}
