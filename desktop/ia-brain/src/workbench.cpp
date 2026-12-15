#include "workbench.hpp"
#include "host_util.hpp"
#include "profile.hpp"
#include <memory>
#include <mutex>
#include <thread>
#include <chrono>
#include <set>
#include <ctime>
#include <winhttp.h>

namespace brain {
namespace {
struct Handle {
    HANDLE h=nullptr;
    explicit Handle(HANDLE value=nullptr):h(value){}
    ~Handle(){if(h && h!=INVALID_HANDLE_VALUE)CloseHandle(h);}
    Handle(const Handle&)=delete;Handle& operator=(const Handle&)=delete;
    HANDLE release(){auto old=h;h=nullptr;return old;}
};
// Ask only the local Ollama service for its installed model names.
json local_models() {
    json names=json::array();
    struct Http { HINTERNET h{}; ~Http(){if(h)WinHttpCloseHandle(h);} };
    wchar_t address[1024]{};
    for(auto key:{L"OLLAMA_BASE_URL",L"OLLAMA_HOST"}){
        auto n=GetEnvironmentVariableW(key,address,1024);
        if(!n)continue;
        if(n>=1024)return names;
        std::wstring s(address);
        if(s!=L"http://localhost:11434"&&s!=L"http://127.0.0.1:11434"&&s!=L"http://localhost:11434/v1"&&s!=L"http://127.0.0.1:11434/v1"&&s!=L"127.0.0.1:11434"&&s!=L"localhost:11434")return names;
        break;
    }
    Http session{WinHttpOpen(L"IA Brain",WINHTTP_ACCESS_TYPE_NO_PROXY,nullptr,nullptr,0)};
    if(!session.h)return names;
    WinHttpSetTimeouts(session.h,800,800,800,1000);
    Http conn{WinHttpConnect(session.h,L"127.0.0.1",11434,0)};
    if(!conn.h)return names;
    Http request{WinHttpOpenRequest(conn.h,L"GET",L"/api/tags",nullptr,WINHTTP_NO_REFERER,WINHTTP_DEFAULT_ACCEPT_TYPES,0)};
    if(!request.h)return names;
    DWORD redirects=WINHTTP_DISABLE_REDIRECTS;
    WinHttpSetOption(request.h,WINHTTP_OPTION_DISABLE_FEATURE,&redirects,sizeof(redirects));
    if(!WinHttpSendRequest(request.h,WINHTTP_NO_ADDITIONAL_HEADERS,0,nullptr,0,0,0)||!WinHttpReceiveResponse(request.h,nullptr))return names;
    std::string body;char buf[8192];DWORD n;
    for(;;){if(!WinHttpReadData(request.h,buf,sizeof(buf),&n))return names;
        if(!n)break;if(body.size()+n>1024*1024)return names;body.append(buf,n);}
    auto response=json::parse(body,nullptr,false);
    if(response.is_object()&&response.contains("models")&&response["models"].is_array())
        for(const auto& entry:response["models"])if(entry.is_object()&&entry.contains("name")&&entry["name"].is_string())names.push_back(entry["name"]);
    return names;
}
std::wstring quote_arg(std::wstring_view value) {
    std::wstring out=L"\"";unsigned backslashes=0;
    for(auto c:value){
        if(c==L'\\'){++backslashes;continue;}
        if(c==L'"')out.append(2*backslashes+1,L'\\');else out.append(backslashes,L'\\');
        out.push_back(c);backslashes=0;
    }
    out.append(2*backslashes,L'\\');out+=L'"';return out;
}
fs::path python(){return executable_folder()/L"engine"/L"python.exe";}
std::wstring invocation(const std::vector<std::wstring>& argv,bool mcp=false){
    std::wstring cmd=quote_arg(python().wstring())+L" -I -B -X utf8 -u -m "+(mcp?L"graphify.serve":L"graphify");
    for(const auto& arg:argv) {if(arg.find(L'\0')!=std::wstring::npos)throw std::runtime_error("An argument contains an invalid character.");cmd+=L" "+quote_arg(arg);}
    if(cmd.size()>32000)throw std::runtime_error("The Graphify command is too long.");
    return cmd;
}
struct Run {
    Handle job,process,reader;
    fs::path folder;
    std::string buffer;
    uint64_t seq=0,dropped=0;
    bool done=false,stopped=false;
    DWORD result=0;
    std::thread listener;
    std::mutex mutex;
    ~Run(){
        if(job.h)TerminateJobObject(job.h,ERROR_CANCELLED);
        if(listener.joinable())listener.join();
    }
};
std::mutex registry;
std::unique_ptr<Run> current;
uint64_t nextRun=0;
constexpr size_t maxOutput=256*1024;
json info(Run* run) {
    if(!run)return {{"active",false},{"id",0},{"output",""},{"done",true}};
    std::lock_guard guard(run->mutex);
    return {{"id",run->seq},{"active",!run->done},{"done",run->done},{"exitCode",run->done?json(run->result):json(nullptr)},
        {"stopped",run->stopped},{"discardedBytes",run->dropped},{"output",run->buffer},{"project",utf8(run->folder.wstring())}};
}
void watch(Run* run) {
    char buf[8192];DWORD n=0;
    while(ReadFile(run->reader.h,buf,sizeof(buf),&n,nullptr)&&n){
        std::lock_guard guard(run->mutex);run->buffer.append(buf,n);
        if(run->buffer.size()>maxOutput){auto count=run->buffer.size()-maxOutput;run->buffer.erase(0,count);run->dropped+=count;}
    }
    WaitForSingleObject(run->process.h,INFINITE);DWORD code=1;GetExitCodeProcess(run->process.h,&code);
    std::lock_guard guard(run->mutex);run->result=code;run->done=true;
}
void launch(const fs::path& dir,const std::vector<std::wstring>& args) {
    if(!fs::is_regular_file(python()))throw std::runtime_error("The bundled engine is missing. Keep the engine folder beside IA Brain V1.exe.");
    if(current && !info(current.get())["done"].get<bool>())throw std::runtime_error("A Graphify command is already running. Stop it or wait for completion.");
    auto run=std::make_unique<Run>();run->folder=dir;run->seq=++nextRun;
    SECURITY_ATTRIBUTES sec{sizeof(sec),nullptr,TRUE};HANDLE rin=nullptr,win=nullptr;
    if(!CreatePipe(&rin,&win,&sec,0))throw std::runtime_error("Cannot capture engine output.");
    run->reader.h=rin;Handle writer(win);
    if(!SetHandleInformation(rin,HANDLE_FLAG_INHERIT,0))throw std::runtime_error("Cannot isolate engine handles.");
    Handle input(CreateFileW(L"NUL",GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE,&sec,OPEN_EXISTING,0,nullptr));
    run->job.h=CreateJobObjectW(nullptr,nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};limits.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if(!run->job.h||!SetInformationJobObject(run->job.h,JobObjectExtendedLimitInformation,&limits,sizeof(limits)))throw std::runtime_error("Cannot manage the local engine process.");
    SIZE_T size=0;InitializeProcThreadAttributeList(nullptr,1,0,&size);
    std::vector<unsigned char> storage(size);auto* attrs=reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if(!InitializeProcThreadAttributeList(attrs,1,0,&size))throw std::runtime_error("Cannot prepare engine startup.");
    struct AttrScope {LPPROC_THREAD_ATTRIBUTE_LIST a;~AttrScope(){DeleteProcThreadAttributeList(a);}} scope{attrs};
    HANDLE handles[]={win,input.h};
    if(!UpdateProcThreadAttribute(attrs,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,handles,sizeof(handles),nullptr,nullptr))throw std::runtime_error("Cannot configure engine streams.");
    STARTUPINFOEXW si{};si.StartupInfo.cb=sizeof(si);si.StartupInfo.dwFlags=STARTF_USESTDHANDLES;si.StartupInfo.hStdInput=input.h;
    si.StartupInfo.hStdOutput=win;si.StartupInfo.hStdError=win;si.lpAttributeList=attrs;
    PROCESS_INFORMATION pi{};auto cmd=invocation(args);
    if(!CreateProcessW(python().c_str(),cmd.data(),nullptr,nullptr,TRUE,EXTENDED_STARTUPINFO_PRESENT|CREATE_NO_WINDOW|CREATE_SUSPENDED,nullptr,dir.c_str(),&si.StartupInfo,&pi))
        throw std::runtime_error("Windows could not start the bundled Graphify engine (error "+std::to_string(GetLastError())+").");
    run->process.h=pi.hProcess;Handle thread(pi.hThread);
    if(!AssignProcessToJobObject(run->job.h,pi.hProcess) || ResumeThread(pi.hThread)==DWORD(-1)){
        TerminateProcess(pi.hProcess,1);throw std::runtime_error("Windows could not start the managed job.");
    }
    run->listener=std::thread(watch,run.get());current=std::move(run);
}
}
std::string workbench_request(const fs::path& project,const std::string& cmd,const std::string& raw) {
    if(cmd=="engine.localModels")return json{{"models",local_models()}}.dump();
    const auto p=json::parse(raw);std::lock_guard guard(registry);
    if(cmd=="engine.info"){
        auto r=info(current.get());
        r["available"]=fs::is_regular_file(python());r["selectedProject"]=utf8(project.wstring());r["curated"]=curated_vault(project);
        return r.dump(-1,' ',false,json::error_handler_t::replace);
    }
    if(cmd=="engine.run"){
        auto args=p.at("args").get<std::vector<std::string>>();if(args.empty())args.push_back("--help");
        if(args.size()>256)throw std::runtime_error("Too many engine arguments.");
        auto help=args[0]=="--help"||args[0]=="--version"||args[0]=="-h"||args[0]=="version";
        if(curated_vault(project)&&!help)throw std::runtime_error("This vault has a curated Atlas. Use Graph analysis or Vault retrieval here. Select a different project for upstream Graphify commands.");
        std::vector<std::wstring> wargs;for(const auto& arg:args)wargs.push_back(wide(arg));
        launch(fs::canonical(project),wargs);
    }else if(cmd=="engine.stop"){
        if(current && current->seq==p.value("id",uint64_t{})){
            std::lock_guard state(current->mutex);
            if(!current->done){current->stopped=true;TerminateJobObject(current->job.h,ERROR_CANCELLED);}
        }
    }else if(cmd!="engine.status")throw std::runtime_error("Unknown engine action.");
    return info(current.get()).dump(-1,' ',false,json::error_handler_t::replace);
}
void stop_workbench(){std::lock_guard guard(registry);current.reset();}
int upstream_console(const std::vector<std::wstring>& args,bool mcp) {
    if(!fs::is_regular_file(python()))throw std::runtime_error("The bundled Graphify engine is missing.");
    auto command=invocation(args,mcp);STARTUPINFOW si{sizeof(si)};PROCESS_INFORMATION pi{};
    if(!CreateProcessW(python().c_str(),command.data(),nullptr,nullptr,TRUE,0,nullptr,nullptr,&si,&pi))
        throw std::runtime_error("Cannot start the bundled Graphify engine.");
    Handle thread(pi.hThread),proc(pi.hProcess);
    WaitForSingleObject(pi.hProcess,INFINITE);DWORD code=1;GetExitCodeProcess(pi.hProcess,&code);return static_cast<int>(code);
}
}
