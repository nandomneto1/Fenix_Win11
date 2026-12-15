#include "host_util.hpp"
#include "code_index.hpp"
#include "concepts.hpp"
#include "graphify.hpp"
#include "vault.hpp"
#include "workbench.hpp"
#include "profile.hpp"
#include "retrieval.hpp"
#include "sync.hpp"
#include "native_atlas_view.hpp"
#include "native_atlas_model.hpp"
#include <commctrl.h>
#include <objbase.h>
#include <appmodel.h>
#include <roapi.h>
#include <winrt/Windows.Storage.h>
#include "WebView2.h"
#include <wrl.h>
#include <shlobj.h>
#include <shellapi.h>
#include <wincrypt.h>
#include <dwmapi.h>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <thread>
#include <functional>
#include <memory>
#include <algorithm>
#include <set>

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;
using namespace brain;
namespace {
constexpr UINT Deliver = WM_APP+1;
const wchar_t* const origin = L"https://brain.local/index.html";
const wchar_t* const title = L"IA Brain V1";
HWND hwnd;
HWND atlasWindow{};
bool editorReady=false;
bool atlasOnly=false;
std::string pendingAtlasPath;
void start_web();
ComPtr<ICoreWebView2Controller> controller;
ComPtr<ICoreWebView2> web;
fs::path base, vault, userData, notebookLibrary;
fs::path syncPeer,engineProject;
bool remember=true, closing=false, ready=false;
const wchar_t* bridge = LR"JS(
(() => {
 if (location.origin !== 'https://brain.local' || window !== window.top) return;
 const pending=new Map(); let seq=0;
 window.chrome.webview.addEventListener('message', ({data})=>{
   if(data.event==='close'){window.dispatchEvent(new Event('brain-close'));return;}
   if(data.event==='atlasNote'){window.dispatchEvent(new CustomEvent('brain-atlas-note',{detail:data}));return;}
   const entry=pending.get(data.id); if(!entry)return; pending.delete(data.id);
   data.ok ? entry.resolve(data.value) : entry.reject(new Error(data.error || 'Operation failed.'));
 });
 Object.defineProperty(window,'brain',{value:Object.freeze({
   nativeAtlas:true,
   call(command,payload={}){return new Promise((resolve,reject)=>{
      const id=++seq;pending.set(id,{resolve,reject});
      try{window.chrome.webview.postMessage({id,command,payload});}catch(e){pending.delete(id);reject(e);}
   });}
 })});
})()
)JS";
class Worker {
    std::mutex lock;
    std::condition_variable changed;
    std::deque<std::function<void()>> queue;
    bool quit=false;
    std::thread thread;
public:
    Worker():thread([this]{
        for(;;){std::function<void()> task;
            { std::unique_lock guard(lock); changed.wait(guard,[&]{return quit||!queue.empty();});
              if(queue.empty()&&quit) return; task=std::move(queue.front()); queue.pop_front(); }
            task();
        }
    }){}
    void submit(std::function<void()> task){
        {std::lock_guard guard(lock);queue.push_back(std::move(task));} changed.notify_one();
    }
    ~Worker(){ {std::lock_guard guard(lock);quit=true;} changed.notify_one();thread.join(); }
};
std::unique_ptr<Worker> worker;
std::wstring lowered(std::wstring s){std::transform(s.begin(),s.end(),s.begin(),::towlower);return s;}
void note_error(const std::wstring& text){MessageBoxW(hwnd,text.c_str(),title,MB_OK|MB_ICONERROR);}
fs::path writable_root(const fs::path& portableRoot) {
    UINT32 length=0;
    const LONG identity=GetCurrentPackageFamilyName(&length,nullptr);
    if(identity==APPMODEL_ERROR_NO_PACKAGE)return portableRoot;
    if(identity!=ERROR_INSUFFICIENT_BUFFER)
        throw std::runtime_error("Windows could not identify the installed package.");
    try{
        // MSIX resources are read-only. LocalFolder is writable and survives Store updates.
        auto location=winrt::Windows::Storage::ApplicationData::Current().LocalFolder().Path();
        if(location.empty())throw std::runtime_error("Windows returned an empty app data path.");
        return fs::path(location.c_str());
    }catch(const winrt::hresult_error&){
        throw std::runtime_error("Cannot open the Windows app data folder for IA Brain.");
    }
}
json vault_info(){
    return {{"root",utf8(vault.wstring())},{"name",utf8(vault.filename().wstring())},{"profile",json::parse(profile_info(vault))}};
}
void select_vault(const fs::path& next) {
    if(!fs::is_directory(next)) throw std::runtime_error("Choose an existing vault folder.");
    auto resolved = fs::canonical(storage::localFolder(next));
    if(remember) publish_bytes(userData/L"settings.json",json{{"vault",utf8(resolved.wstring())}}.dump(2));
    if(vault!=resolved){
        if(IsWindow(atlasWindow))DestroyWindow(atlasWindow);
        atlasWindow=nullptr;
        pendingAtlasPath.clear();
    }
    vault=resolved;syncPeer.clear();engineProject=vault;
}
fs::path demo_vault(){
    auto seed=base/L"example-vault";
    if(!fs::is_directory(seed)) throw std::runtime_error("The packaged example-vault folder is missing.");
    const auto& library=notebookLibrary; fs::create_directories(library);
    auto demo=library/L"First vault";
    if(!fs::exists(demo)){
        auto staging=library/(L".starter-"+std::to_wstring(GetCurrentProcessId()));
        if(!fs::create_directory(staging)) throw std::runtime_error("Could not prepare the starter vault.");
        try {
            fs::copy(seed,staging,fs::copy_options::recursive);
            if(!MoveFileExW(staging.c_str(),demo.c_str(),MOVEFILE_WRITE_THROUGH) && !fs::is_directory(demo))
                throw std::runtime_error("Cannot install the starter vault.");
        } catch(...){std::error_code ec;fs::remove_all(staging,ec);throw;}
        if(fs::exists(staging)){std::error_code ec;fs::remove_all(staging,ec);}
    }
    return demo;
}
fs::path pick(bool folder,const wchar_t* caption=nullptr){
    ComPtr<IFileOpenDialog> dialog;
    if(FAILED(CoCreateInstance(CLSID_FileOpenDialog,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&dialog))))
        throw std::runtime_error("Windows could not open the file picker.");
    FILEOPENDIALOGOPTIONS opts{};dialog->GetOptions(&opts);
    dialog->SetOptions(opts|FOS_FORCEFILESYSTEM|FOS_PATHMUSTEXIST|(folder?FOS_PICKFOLDERS:FOS_FILEMUSTEXIST));
    dialog->SetTitle(caption?caption:(folder?L"Open a vault folder":L"Attach a file to this vault"));
    HRESULT hr=dialog->Show(hwnd);if(hr==HRESULT_FROM_WIN32(ERROR_CANCELLED))return {};
    if(FAILED(hr))throw std::runtime_error("The file picker failed.");
    ComPtr<IShellItem> item;PWSTR raw=nullptr;
    if(FAILED(dialog->GetResult(&item))||FAILED(item->GetDisplayName(SIGDN_FILESYSPATH,&raw)))throw std::runtime_error("Windows did not return a local file.");
    fs::path result(raw);CoTaskMemFree(raw);return result;
}
bool safe_open_type(const fs::path& path){
    static const std::set<std::wstring> types={L".png",L".jpg",L".jpeg",L".gif",L".webp",L".bmp",L".pdf",L".txt",L".mp3",L".wav",L".mp4",L".ogg",L".webm",L".m4a",L".flac"};
    return types.contains(lowered(path.extension().wstring()));
}
fs::path pick_html(){
    ComPtr<IFileSaveDialog> dialog;
    if(FAILED(CoCreateInstance(CLSID_FileSaveDialog,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&dialog))))
        throw std::runtime_error("Windows could not open the export dialog.");
    COMDLG_FILTERSPEC filter{L"HTML notebook",L"*.html"};
    dialog->SetFileTypes(1,&filter);dialog->SetDefaultExtension(L"html");dialog->SetFileName(L"Notebook.html");
    FILEOPENDIALOGOPTIONS opts{};dialog->GetOptions(&opts);dialog->SetOptions(opts|FOS_FORCEFILESYSTEM|FOS_OVERWRITEPROMPT|FOS_STRICTFILETYPES);
    auto hr=dialog->Show(hwnd);if(hr==HRESULT_FROM_WIN32(ERROR_CANCELLED))return {};
    ComPtr<IShellItem> item;PWSTR raw=nullptr;
    if(FAILED(hr)||FAILED(dialog->GetResult(&item))||FAILED(item->GetDisplayName(SIGDN_FILESYSPATH,&raw)))throw std::runtime_error("Could not select an export file.");
    fs::path path(raw);CoTaskMemFree(raw);
    if(lowered(path.extension().wstring())!=L".html")throw std::runtime_error("Choose an .html file for this export.");
    return path;
}
void shell_open(const std::wstring& path){
    if(reinterpret_cast<INT_PTR>(ShellExecuteW(hwnd,L"open",path.c_str(),nullptr,nullptr,SW_SHOWNORMAL))<=32)
       throw std::runtime_error("Windows could not open this item.");
}
json attach(const fs::path& root,const fs::path& src){
    if(!fs::is_regular_file(src))throw std::runtime_error("Select a regular file.");
    if(fs::file_size(src)>256ull*1024*1024)throw std::runtime_error("Attachments must be under 256 MiB.");
    auto dir=safe_vault_path(root,"Attachments");fs::create_directories(dir);
    for(unsigned n=0;n<10000;++n){
        auto name=n?src.stem().wstring()+L" ("+std::to_wstring(n)+L")"+src.extension().wstring():src.filename().wstring();
        auto relative=utf8((fs::path(L"Attachments")/name).generic_wstring());
        auto dest=safe_vault_path(root,relative);
        if(CopyFileW(src.c_str(),dest.c_str(),TRUE))return {{"path",relative}};
        auto err=GetLastError();if(err!=ERROR_FILE_EXISTS&&err!=ERROR_ALREADY_EXISTS)throw std::runtime_error("Cannot copy this attachment into the vault.");
    }
    throw std::runtime_error("Too many attachments share this name.");
}
json image_data(const fs::path& root,const json& payload){
    auto p=safe_vault_path(root,payload.at("path").get<std::string>());auto ext=lowered(p.extension().wstring());
    static const std::map<std::wstring,std::string> images={{L".jpg","jpeg"},{L".jpeg","jpeg"},{L".png","png"},{L".gif","gif"},{L".webp","webp"},{L".bmp","bmp"}};
    auto type=images.find(ext);if(type==images.end())throw std::runtime_error("This picture type cannot be displayed inline.");
    auto bytes=read_small(p,8ull*1024*1024);DWORD length=0;
    auto* raw=reinterpret_cast<const BYTE*>(bytes.data());DWORD n=static_cast<DWORD>(bytes.size());
    if(n==0||!CryptBinaryToStringA(raw,n,CRYPT_STRING_BASE64|CRYPT_STRING_NOCRLF,nullptr,&length))throw std::runtime_error("Invalid image.");
    std::string b64(length,'\0');if(!CryptBinaryToStringA(raw,n,CRYPT_STRING_BASE64|CRYPT_STRING_NOCRLF,b64.data(),&length))throw std::runtime_error("Cannot encode image.");
    b64.resize(length);return {{"dataUrl","data:image/"+type->second+";base64,"+b64}};
}
json source_text(const fs::path& root,const json& payload){
    auto p=safe_vault_path(root,payload.at("path").get<std::string>());
    static const std::set<std::wstring> formats={L".c",L".cc",L".cpp",L".cxx",L".h",L".hh",L".hpp",L".cs",L".rs",L".go",L".swift",L".kt",L".java",L".py",L".js",L".jsx",L".mjs",L".ts",L".tsx",L".rb",L".php",L".lua",L".txt",L".json",L".yaml",L".yml",L".toml",L".css",L".html"};
    if(!formats.contains(lowered(p.extension().wstring())))throw std::runtime_error("Unsupported source file type.");
    auto content=read_small(p,1024*1024);
    if(content.find('\0')!=content.npos)throw std::runtime_error("This is a binary file.");
    if(!content.empty()&&!MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,content.data(),static_cast<int>(content.size()),nullptr,0))throw std::runtime_error("Source preview requires a UTF-8 text file.");
    return {{"content",content}};
}
void reply(const json& obj){
    if(web){auto s=wide(obj.dump(-1,' ',false,json::error_handler_t::replace));web->PostWebMessageAsJson(s.c_str());}
}
void deliver_atlas_note(){
    if(!editorReady || pendingAtlasPath.empty())return;
    reply({{"event","atlasNote"},{"root",utf8(vault.wstring())},{"path",pendingAtlasPath}});
    pendingAtlasPath.clear();
}
LRESULT CALLBACK atlas_lifetime(HWND window,UINT message,WPARAM w,LPARAM l,UINT_PTR id,DWORD_PTR){
    if(message==WM_NCDESTROY){
        if(window==atlasWindow)atlasWindow=nullptr;
        RemoveWindowSubclass(window,atlas_lifetime,id);
        if(atlasOnly)PostMessageW(hwnd,WM_CLOSE,0,0);
    }
    return DefSubclassProc(window,message,w,l);
}
void open_atlas(){
    if(IsWindow(atlasWindow)){
        ShowWindow(atlasWindow,IsIconic(atlasWindow)?SW_RESTORE:SW_SHOW);
        SetForegroundWindow(atlasWindow);
        return;
    }
    native_atlas::VaultAccess access;
    access.markdownGraph=[root=vault]{return vault_request(root,"graph","{}");};
    if(curated_vault(vault))access.excludePath=[](const std::string& path){return protected_topic_path(wide(path));};
    atlasWindow=native_atlas::show(atlasOnly?nullptr:hwnd,vault,[openedVault=vault](std::wstring relative){
        if(openedVault!=vault)return;
        try{
            auto path=utf8(fs::path(relative).generic_wstring());
            auto file=safe_vault_path(vault,path);
            if(lowered(file.extension().wstring())!=L".md"||!fs::is_regular_file(file))
                throw std::runtime_error("The linked Markdown file is unavailable in this vault.");
            pendingAtlasPath=std::move(path);
            if(atlasOnly){
                atlasOnly=false;
                SetWindowLongPtrW(atlasWindow,GWLP_HWNDPARENT,reinterpret_cast<LONG_PTR>(hwnd));
                ShowWindow(hwnd,SW_SHOWNORMAL);
                start_web();
            }
            ShowWindow(atlasWindow,SW_HIDE);
            SetForegroundWindow(hwnd);
            deliver_atlas_note();
        }catch(const std::exception& e){MessageBoxW(atlasWindow,wide(e.what()).c_str(),L"Knowledge Atlas",MB_OK|MB_ICONWARNING);}
    },std::move(access));
    if(!atlasWindow)throw std::runtime_error("Windows could not open the Knowledge Atlas.");
    if(!SetWindowSubclass(atlasWindow,atlas_lifetime,1,0)){
        DestroyWindow(atlasWindow);atlasWindow=nullptr;
        throw std::runtime_error("Windows could not initialize the Atlas window.");
    }
}
void post_response(json envelope){
    auto p=std::make_unique<json>(std::move(envelope));
    if(PostMessageW(hwnd,Deliver,0,reinterpret_cast<LPARAM>(p.get()))) p.release();
}
void handle(const json& msg){
    auto id=msg.at("id").get<uint64_t>();auto cmd=msg.at("command").get<std::string>();auto p=msg.at("payload");
    if(!p.is_object())throw std::runtime_error("Invalid request.");
    try {
        json value;
        if(cmd=="current") value=vault_info();
        else if(cmd=="atlas.open"){open_atlas();value={{"opened",true}};}
        else if(cmd=="atlas.editorReady"){editorReady=true;deliver_atlas_note();value={{"ready",true}};}
        else if(cmd=="closeReady"){DestroyWindow(hwnd);return;}
        else if(cmd=="closeCancelled"){closing=false;KillTimer(hwnd,1);value={{"ok",true}};}
        else if(cmd=="sync.choose"||cmd=="engine.choose"){
            const bool syncing=cmd=="sync.choose";
            auto next=pick(true,syncing?L"Choose your shared, OneDrive, or USB folder":L"Choose the Graphify project folder");
            if(next.empty())value={{"cancelled",true}};
            else{auto path=fs::canonical(next);if(syncing)syncPeer=path;else engineProject=path;value={{"path",utf8(path.wstring())}};}
        }
        else if(cmd=="engine.useVault"){engineProject=vault;value={{"path",utf8(vault.wstring())}};}
        else if(cmd=="openVault"||cmd=="openDemo"){
            auto next=cmd=="openDemo"?demo_vault():pick(true);
            if(next.empty())value={{"cancelled",true}};else{select_vault(next);value=vault_info();}
        } else if(cmd=="revealVault"){shell_open(vault.wstring()); value={{"opened",true}};}
        else if(cmd=="saveHtml"){
            auto html=p.at("html").get<std::string>();
            if(html.size()>48ull*1024*1024)throw std::runtime_error("Export a smaller folder. The HTML limit is 48 MiB.");
            auto target=pick_html();if(target.empty())value={{"cancelled",true}};
            else{publish_bytes(target,html);value={{"path",utf8(target.wstring())}};}
        }
        else if(cmd=="openExternal"){
            auto url=p.at("url").get<std::string>();
            if(!(url.starts_with("https://")||url.starts_with("http://"))||url.size()>4096||url.find_first_of("\r\n\t \"\\")!=url.npos||url.find('\0')!=url.npos)
                throw std::runtime_error("Choose an HTTP or HTTPS link.");
            shell_open(wide(url));value={{"opened",true}};
        } else if(cmd=="openAttachment"){
            auto path=safe_vault_path(vault,p.at("path").get<std::string>());
            if(!fs::is_regular_file(path)||!safe_open_type(path))throw std::runtime_error("Open this file from File Explorer.");
            shell_open(path.wstring());value={{"opened",true}};
        } else {
            fs::path file;
            if(cmd=="chooseAttachment"){file=pick(false);if(file.empty()){reply({{"id",id},{"ok",true},{"value",{{"cancelled",true}}}});return;}}
            auto root=vault,peer=syncPeer,project=engineProject;
            worker->submit([id,cmd,p=std::move(p),root,peer,project,file]{
                try{
                    json value;
                    if(cmd=="readImage")value=image_data(root,p);
                    else if(cmd=="readSource")value=source_text(root,p);
                    else if(cmd=="chooseAttachment")value=attach(root,file);
                    else if(cmd.starts_with("engine."))value=json::parse(workbench_request(project,cmd,p.dump()));
                    else if(cmd.starts_with("retrieval."))value=json::parse(retrieval_request(root,cmd,p.dump()));
                    else if(cmd.starts_with("sync.")){
                        if(peer.empty())throw std::runtime_error("Choose a shared folder or removable drive first.");
                        value=json::parse(sync_request(root,peer,cmd,p.dump()));
                    }
                    else if(cmd=="profile")value=json::parse(profile_info(root));
                    else if(cmd=="graph.buildCode")value=json::parse(build_code_index(root,p.dump()));
                    else if(cmd=="graph.buildConcepts")value=json::parse(build_concept_graph(root,p.dump()));
                    else if(cmd.starts_with("graph."))value=json::parse(graphify_request(root,cmd,p.dump()));
                    else value=json::parse(vault_request(root,cmd,p.dump()));
                    post_response({{"id",id},{"ok",true},{"value",std::move(value)}});
                }catch(const std::exception& e){post_response({{"id",id},{"ok",false},{"error",e.what()}});}
            });return;
        }
        reply({{"id",id},{"ok",true},{"value",std::move(value)}});
    }catch(const std::exception& e){reply({{"id",id},{"ok",false},{"error",e.what()}});}
}
void start_web() {
    auto environment=Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
      [](HRESULT hr,ICoreWebView2Environment* env)->HRESULT{
        if(FAILED(hr)||!env){note_error(L"The Microsoft Edge WebView2 Runtime could not start.");DestroyWindow(hwnd);return S_OK;}
        return env->CreateCoreWebView2Controller(hwnd,Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
          [](HRESULT result,ICoreWebView2Controller* c)->HRESULT{
            if(FAILED(result)||!c){note_error(L"Cannot create the WebView2 window.");DestroyWindow(hwnd);return S_OK;}
            controller=c; c->get_CoreWebView2(&web);
            ComPtr<ICoreWebView2_3> mapped;web.As(&mapped);
            if(!mapped||FAILED(mapped->SetVirtualHostNameToFolderMapping(L"brain.local",(base/L"ui").c_str(),COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY))){
                note_error(L"Update Microsoft Edge WebView2 to open IA Brain.");DestroyWindow(hwnd);return S_OK;
            }
            ComPtr<ICoreWebView2Settings> settings;web->get_Settings(&settings);
            settings->put_AreDevToolsEnabled(FALSE);settings->put_IsStatusBarEnabled(FALSE);settings->put_AreHostObjectsAllowed(FALSE);
            ComPtr<ICoreWebView2Settings3> extra; if(SUCCEEDED(settings.As(&extra)))extra->put_AreBrowserAcceleratorKeysEnabled(FALSE);
            EventRegistrationToken token;
            web->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>([](ICoreWebView2*,ICoreWebView2NavigationStartingEventArgs* args)->HRESULT{
                PWSTR uri=nullptr;args->get_Uri(&uri);std::wstring s=uri?uri:L"";CoTaskMemFree(uri);
                if(s!=origin)args->put_Cancel(TRUE);return S_OK;
            }).Get(),&token);
            web->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>([](ICoreWebView2*,ICoreWebView2NewWindowRequestedEventArgs* args)->HRESULT{
                args->put_Handled(TRUE);return S_OK;
            }).Get(),&token);
            web->add_PermissionRequested(Callback<ICoreWebView2PermissionRequestedEventHandler>([](ICoreWebView2*,ICoreWebView2PermissionRequestedEventArgs* args)->HRESULT{
                args->put_State(COREWEBVIEW2_PERMISSION_STATE_DENY);return S_OK;
            }).Get(),&token);
            web->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>([](ICoreWebView2*,ICoreWebView2WebMessageReceivedEventArgs* args)->HRESULT{
                PWSTR source=nullptr;args->get_Source(&source);
                bool trusted=source&&std::wstring_view(source)==origin;CoTaskMemFree(source);if(!trusted)return S_OK;
                PWSTR raw=nullptr;
                if(SUCCEEDED(args->get_WebMessageAsJson(&raw))&&raw){
                    try{auto msg=json::parse(utf8(raw));handle(msg);}catch(...){}CoTaskMemFree(raw);
                }return S_OK;
            }).Get(),&token);
            web->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>([](ICoreWebView2*,ICoreWebView2NavigationCompletedEventArgs* args)->HRESULT{
                BOOL ok=FALSE;args->get_IsSuccess(&ok);ready=ok;
                if(!ok){note_error(L"Cannot load ui/index.html from the app folder.");DestroyWindow(hwnd);}return S_OK;
            }).Get(),&token);
            RECT rc;GetClientRect(hwnd,&rc);controller->put_Bounds(rc);
            web->AddScriptToExecuteOnDocumentCreated(bridge,Callback<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>([](HRESULT res,LPCWSTR)->HRESULT{
                if(FAILED(res)){note_error(L"Could not initialize the native app bridge.");DestroyWindow(hwnd);return S_OK;} return web->Navigate(origin);
            }).Get());
            return S_OK;
          }).Get());
      });
    HRESULT hr=CreateCoreWebView2EnvironmentWithOptions(nullptr,(userData/L"WebView").c_str(),nullptr,environment.Get());
    if(FAILED(hr)){note_error(L"Microsoft Edge WebView2 Runtime is required to open IA Brain V1.");DestroyWindow(hwnd);}
}
LRESULT CALLBACK window_proc(HWND window,UINT msg,WPARAM w,LPARAM l){
    switch(msg){
    case WM_SIZE: if(controller){RECT r;GetClientRect(window,&r);controller->put_Bounds(r);}return 0;
    case WM_SETFOCUS:if(controller)controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);return 0;
    case WM_GETMINMAXINFO:{auto* info=reinterpret_cast<MINMAXINFO*>(l);info->ptMinTrackSize={680,470};return 0;}
    case Deliver:{std::unique_ptr<json> envelope(reinterpret_cast<json*>(l));reply(*envelope);return 0;}
    case WM_TIMER:if(w==1){KillTimer(window,1);closing=false;}return 0;
    case WM_CLOSE:
        if(web&&ready){if(!closing){closing=true;SetTimer(window,1,6000,nullptr);web->PostWebMessageAsJson(L"{\"event\":\"close\"}");}
            return 0;}
        DestroyWindow(window);return 0;
    case WM_DESTROY:PostQuitMessage(0);return 0;
    default:return DefWindowProcW(window,msg,w,l);
    }
}
}
int WINAPI wWinMain(HINSTANCE instance,HINSTANCE,PWSTR,int show) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if(FAILED(RoInitialize(RO_INIT_SINGLETHREADED)))return 1;
    int exitCode=0;
    try{
        base=executable_folder();
        const auto dataRoot=writable_root(base);
        userData=dataRoot/L"userdata";
        notebookLibrary=dataRoot/L"notebooks";
        int argc=0;auto argv=CommandLineToArgvW(GetCommandLineW(),&argc);
        fs::path chosen;
        bool atlasFirst=false;
        std::wstring note;
        for(int i=1;i<argc;++i){
            std::wstring arg=argv[i];
            if(arg==L"--atlas"){atlasFirst=true;}
            else if(arg==L"--vault"&&i+1<argc){chosen=argv[++i];remember=false;}
            else if(arg.starts_with(L"--open=")){note=arg.substr(7);}
            else if(arg==L"--profile"&&i+1<argc){userData=fs::absolute(argv[++i]);}
        }LocalFree(argv);
        fs::create_directories(userData);
        if(chosen.empty()&&fs::exists(userData/L"settings.json")){
            try{auto v=json::parse(read_small(userData/L"settings.json",65536));auto p=fs::path(wide(v.at("vault").get<std::string>()));if(fs::is_directory(p))chosen=p;}catch(...){}
        }
        if(chosen.empty())chosen=demo_vault();
        select_vault(chosen);
        if(!note.empty()){
            auto relative=utf8(fs::path(note).generic_wstring());
            const auto file=safe_vault_path(vault,relative);
            if(lowered(file.extension().wstring())!=L".md"||!fs::is_regular_file(file))
                throw std::runtime_error("The linked Markdown file is unavailable in this vault.");
            pendingAtlasPath=std::move(relative);
            atlasFirst=false;
        }
        if(!fs::is_regular_file(base/L"ui/index.html"))throw std::runtime_error("The app needs its ui folder next to the executable.");
        WNDCLASSW cls{};cls.lpfnWndProc=window_proc;cls.hInstance=instance;cls.hCursor=LoadCursorW(nullptr,IDC_ARROW);
        cls.hIcon=LoadIconW(instance,MAKEINTRESOURCEW(101));cls.hbrBackground=static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));cls.lpszClassName=L"IABrainV1Window";
        RegisterClassW(&cls);
        hwnd=CreateWindowExW(0,cls.lpszClassName,title,WS_OVERLAPPEDWINDOW,CW_USEDEFAULT,CW_USEDEFAULT,1320,860,nullptr,nullptr,instance,nullptr);
        if(!hwnd)throw std::runtime_error("Windows could not create the app window.");
        BOOL dark=TRUE;DwmSetWindowAttribute(hwnd,20,&dark,sizeof(dark));
        worker=std::make_unique<Worker>();
        atlasOnly=atlasFirst;
        if(atlasOnly)open_atlas();
        else {ShowWindow(hwnd,show);UpdateWindow(hwnd);start_web();}
        MSG msg{};while(GetMessageW(&msg,nullptr,0,0)>0){TranslateMessage(&msg);DispatchMessageW(&msg);}
    }catch(const std::exception& e){note_error(wide(e.what()));exitCode=1;}
    native_atlas::finish_loads();
    worker.reset();stop_workbench();if(controller)controller->Close();web.Reset();controller.Reset();
    RoUninitialize();return exitCode;
}

