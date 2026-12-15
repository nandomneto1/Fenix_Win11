#include "code_index.hpp"
#include "host_util.hpp"
#include "profile.hpp"
#include <objbase.h>
#include <algorithm>
#include <chrono>
#include <set>
#include <unordered_map>
#include <sstream>

namespace brain {
namespace {
std::wstring lowercase(std::wstring s) {
    std::transform(s.begin(),s.end(),s.begin(),::towlower); return s;
}
bool collect_source(const fs::path& path) {
    static const std::set<std::wstring> extensions = {L".c",L".cc",L".cpp",L".cxx",L".h",L".hh",L".hpp",L".cs",L".rs",L".go",L".swift",L".kt",L".java",L".py",L".js",L".jsx",L".mjs",L".ts",L".tsx",L".rb",L".php",L".lua"};
    return extensions.contains(lowercase(path.extension().wstring()));
}
bool ignore_dir(const fs::path& path) {
    static const std::set<std::wstring> excluded = {L"graphify-out",L"node_modules",L"third_party",L"vendor",L"venv",L"dist",L"build",L"out",L"target",L"__pycache__",L"userdata",L"packages"};
    auto name = lowercase(path.filename().wstring());
    return name.empty() || name[0]==L'.' || excluded.contains(name);
}
fs::path output_path(const fs::path& root) {
    fs::path p=root;
    for (const wchar_t* part : {L".ia-brain",L"code-index",L"graphify-out"}) {
        p/=part;
        if (reparse(p)) throw std::runtime_error("The code index directory is a link. Choose a regular vault folder.");
        fs::create_directory(p);
    }
    p/=L"graph.json";
    if (reparse(p)) throw std::runtime_error("The code index output is a link.");
    return p;
}
std::vector<fs::path> sources(const fs::path& root,size_t& skipped) {
    std::vector<fs::path> files;
    uintmax_t total=0;
    for(auto it=fs::recursive_directory_iterator(root,fs::directory_options::skip_permission_denied); it!=fs::recursive_directory_iterator();++it) {
        auto path=it->path();
        if(reparse(path) || (it->is_directory() && ignore_dir(path))) { it.disable_recursion_pending(); continue; }
        if(!it->is_regular_file() || !collect_source(path) || path.filename().wstring().starts_with(L".")) continue;
        auto size=it->file_size();
        if(size>4*1024*1024 || files.size()>=30000 || total+size>512ull*1024*1024) { ++skipped; continue; }
        total+=size; files.push_back(path.lexically_relative(root));
    }
    std::sort(files.begin(),files.end());
    return files;
}
struct Scratch {
    fs::path path;
    Scratch(){
        GUID id{}; CoCreateGuid(&id); wchar_t s[40]{}; StringFromGUID2(id,s,40);
        path=fs::temp_directory_path()/(std::wstring(L"IA-Brain-index-")+s);
        if(!fs::create_directory(path)) throw std::runtime_error("Cannot create the indexing workspace.");
    }
    ~Scratch(){std::error_code ec;fs::remove_all(path,ec);}
};
fs::path graphify_python() {
    const fs::path p=executable_folder()/L"engine/python.exe";
    return fs::is_regular_file(p)?p:fs::path{};
}
std::wstring quote(const fs::path& path) {
    // Paths are normalized and never end with a directory separator here.
    return L"\""+path.wstring()+L"\"";
}
json ast_graph(const fs::path& python,const fs::path& root,const std::vector<fs::path>& files) {
    Scratch job;
    auto input=job.path/L"source", output=job.path/L"result";
    fs::create_directories(input); fs::create_directories(output);
    for(const auto& f:files) {
        auto destination=input/f;
        fs::create_directories(destination.parent_path()); fs::copy_file(root/f,destination);
    }
    std::wstring cmd=quote(python)+L" -I -B -X utf8 -m graphify extract "+quote(input)+L" --code-only --no-dedup --no-cluster --max-workers 2 --out "+quote(output);
    STARTUPINFOW si{sizeof(si)}; PROCESS_INFORMATION pi{};
    HANDLE group=CreateJobObjectW(nullptr,nullptr);
    if(!group) throw std::runtime_error("Cannot start a managed Graphify job.");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{};
    limit.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(group,JobObjectExtendedLimitInformation,&limit,sizeof(limit));
    if(!CreateProcessW(python.c_str(),cmd.data(),nullptr,nullptr,FALSE,CREATE_NO_WINDOW|CREATE_SUSPENDED,nullptr,job.path.c_str(),&si,&pi)){
        CloseHandle(group); throw std::runtime_error("Windows could not launch the bundled Graphify engine.");
    }
    if(!AssignProcessToJobObject(group,pi.hProcess)){
        TerminateProcess(pi.hProcess,1);CloseHandle(pi.hThread);CloseHandle(pi.hProcess);CloseHandle(group);
        throw std::runtime_error("Windows could not isolate the Graphify job.");
    }
    ResumeThread(pi.hThread);CloseHandle(pi.hThread);
    auto wait=WaitForSingleObject(pi.hProcess,180000);
    DWORD code=1; GetExitCodeProcess(pi.hProcess,&code);
    CloseHandle(group); CloseHandle(pi.hProcess);
    if(wait!=WAIT_OBJECT_0 || code!=0) throw std::runtime_error(wait==WAIT_TIMEOUT?"Graphify exceeded three minutes.":"Graphify did not finish its local AST extraction.");
    auto graph=json::parse(read_small(output/L"graphify-out/graph.json",128ull*1024*1024));
    if(!graph.contains("nodes") || !graph.at("nodes").is_array()) throw std::runtime_error("Graphify returned an invalid graph.");
    // Rebind file references emitted against the short-lived input directory.
    auto normalize=[&](json& row) {
        for(const char* key:{"source_file","file","path"}) {
            if(!row.contains(key)||!row[key].is_string()) continue;
            auto p=fs::path(wide(row[key].get<std::string>()));
            if(p.is_absolute()) {
                auto rel=p.lexically_relative(input);
                if(!rel.empty() && *rel.begin()!=L"..") row[key]=utf8(rel.generic_wstring());
            }
        }
    };
    for(auto& n:graph["nodes"]) normalize(n);
    for(const char* key:{"edges","links"}) if(graph.contains(key)) for(auto& e:graph.at(key)) normalize(e);
    return graph;
}
std::string import_reference(std::string line) {
    auto pos=line.find_first_not_of(" \t"); if(pos==std::string::npos) return {};
    line.erase(0,pos);
    if(line.starts_with("#include")||line.starts_with("import ")||line.starts_with("export ")||line.find("require(")!=std::string::npos) {
        auto start=line.find_first_of("\"'"); if(start!=std::string::npos){
            auto end=line.find(line[start],start+1); if(end!=std::string::npos) return line.substr(start+1,end-start-1);
        }
    }
    std::istringstream tokens(line);std::string op,ref; tokens>>op>>ref;
    if(op=="from"||op=="import"){
        auto end=ref.find_first_of(",;"); if(end!=std::string::npos) ref.resize(end);
        if(ref.starts_with(".")) ref.erase(0,1);
        std::replace(ref.begin(),ref.end(),'.','/'); return ref;
    }
    if((op=="mod"||op=="pub") && line.find(';')!=std::string::npos){
        if(op=="pub" && !(ref=="mod" && (tokens>>ref))) return {};
        if(ref.ends_with(";")) ref.pop_back(); return ref;
    }
    return {};
}
json native_graph(const fs::path& root,const std::vector<fs::path>& files){
    json nodes=json::array(), links=json::array();
    std::unordered_map<std::wstring,std::string> aliases;
    auto add=[&](const fs::path& key,const std::string& id){
        auto k=lowercase(key.lexically_normal().generic_wstring()); auto [item,fresh]=aliases.emplace(k,id);
        if(!fresh && item->second!=id) item->second.clear();
    };
    for(auto f:files){
        auto id=utf8(f.generic_wstring());
        nodes.push_back({{"id",id},{"label",utf8(f.filename().wstring())},{"source_file",id},{"file_type","code"}});
        add(f,id);add(f.filename(),id);add(f.stem(),id);add(f.replace_extension(),id);
    }
    for(const auto& f:files){
        auto src=utf8(f.generic_wstring());std::set<std::string> edges;
        std::istringstream stream(read_small(root/f,4*1024*1024));std::string line;
        while(std::getline(stream,line)){
            auto ref=import_reference(line); if(ref.empty()||ref.size()>1024) continue;
            std::wstring wref; try {wref=wide(ref);}catch(...){continue;}
            for(const auto& candidate:{f.parent_path()/wref,fs::path(wref)}){
                auto found=aliases.find(lowercase(candidate.lexically_normal().generic_wstring()));
                if(found!=aliases.end()&&!found->second.empty()&&found->second!=src){edges.insert(found->second);break;}
            }
        }
        for(auto& dst:edges) links.push_back({{"source",src},{"target",dst},{"relation","imports"},{"confidence","EXTRACTED"}});
    }
    return {{"directed",true},{"multigraph",false},{"graph",{{"producer","IA Brain C++ file import index"}}},{"nodes",nodes},{"links",links}};
}
}
std::string build_code_index(const fs::path& root,const std::string& payload) {
    if(curated_vault(root)) throw std::runtime_error("Open a separate source project to build a code index. This vault uses its curated graph and Atlas.");
    auto params=json::parse(payload);
    auto engine=params.value("engine",std::string("auto"));
    if(engine!="native"&&engine!="graphify"&&engine!="auto") throw std::runtime_error("Unknown index engine.");
    size_t skipped=0;
    auto files=sources(root,skipped);
    if(files.empty()) throw std::runtime_error("This vault has no supported source files to index.");
    auto python=graphify_python();std::string warning;json graph;
    if(engine!="native"&&!python.empty()){
        try {graph=ast_graph(python,root,files);engine="graphify";}
        catch(const std::exception& e){if(engine=="graphify") throw;warning=e.what();}
    }
    if(graph.is_null()) {
        if(engine=="graphify") throw std::runtime_error("The bundled Graphify runtime is missing. Restore the engine folder beside the application.");
        if(engine=="auto" && python.empty()) warning="The bundled Graphify engine is missing. The file import index was used.";
        graph=native_graph(root,files);engine="native";
    }
    auto destination=output_path(root);publish_bytes(destination,graph.dump());
    return json{{"source","code"},{"engine",engine},{"files",files.size()},{"nodes",graph["nodes"].size()},{"skipped",skipped},{"warning",warning}}.dump();
}
}

