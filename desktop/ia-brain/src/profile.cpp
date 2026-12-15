#include "profile.hpp"
#include "host_util.hpp"
#include <algorithm>
#include <cwctype>
#include <set>
namespace brain {
bool curated_vault(const fs::path& root) {
    std::error_code ec;
    return fs::is_regular_file(root/L"graphify-out"/L"atlas.json",ec) &&
        (fs::is_regular_file(root/L".ia-brain"/L"curated-vault-v1",ec) ||
         fs::is_regular_file(root/L"graphify-out"/L"english-retrieval.sqlite",ec) ||
         fs::is_regular_file(root/L".obsidian"/L"plugins"/L"english-vault-rag"/L"manifest.json",ec));
}
bool protected_topic_path(std::wstring text) {
    std::transform(text.begin(),text.end(),text.begin(),::towlower);
    for(const auto token:{L"badusb",L"bad usb",L"bad-usb",L"bad_usb",L"keystroke injection",L"keystroke-injection",L"jammer",L"jamming",L"radio interference",L"radio-interference",L"electromagnetic pulse"})
        if(text.find(token)!=text.npos)return true;
    for(auto &c:text)if(!std::iswalnum(c))c=L' ';
    return (L" "+text+L" ").find(L" emp ")!=std::wstring::npos;
}
namespace {
json read_config(const fs::path& folder,const wchar_t* name,json& warnings){
    auto file=folder/name;std::error_code ec;
    if(!fs::is_regular_file(file,ec)||reparse(file)||reparse(folder))return json::object();
    try{return json::parse(read_small(file,4u*1024*1024));}
    catch(...){warnings.push_back(utf8(name));return json::object();}
}
std::string relative(std::string s){
    std::replace(s.begin(),s.end(),'\\','/');
    if(s.empty()||s.front()=='/'||s.find(':')!=s.npos||s.find('\0')!=s.npos)return {};
    auto p=fs::path(wide(s));for(const auto& part:p)if(part==L".."||part==L"."||part.wstring().starts_with(L"."))return {};
    return s;
}
std::string str(const json& o,const char* key){return o.is_object()&&o.contains(key)&&o[key].is_string()?o[key].get<std::string>():"";}
void bookmarks(const json& j,json& paths,unsigned depth=0){
    if(depth>20||!j.is_array())return;
    for(const auto& n:j){if(paths.size()>=2000)break;auto p=relative(str(n,"path"));
        if(str(n,"type")=="file"&&!p.empty())paths.push_back(p);
        if(n.is_object()&&n.contains("items"))bookmarks(n["items"],paths,depth+1);}
}
void tabs(const json& j,std::string_view active,json& result,unsigned depth=0){
    if(depth>25||!j.is_object())return;
    if(j.contains("state")&&j["state"].is_object()){
        const auto& state=j["state"];
        if(str(state,"type")=="markdown"&&state.contains("state")){
            auto file=relative(str(state["state"],"file"));if(!file.empty()){
                if(result["tabs"].size()<100)result["tabs"].push_back(file);
                if(str(j,"id")==active)result["activeFile"]=file;
            }
        }
    }
    if(j.contains("children")&&j["children"].is_array())for(const auto& c:j["children"])tabs(c,active,result,depth+1);
}
}
std::string profile_info(const fs::path& root){
    auto dir=root/L".obsidian";json warnings=json::array();
    json result={{"hasSettings",fs::is_directory(dir)&&!reparse(dir)},{"curated",curated_vault(root)},{"bookmarks",json::array()},
        {"tabs",json::array()},{"core",json::array()},{"plugins",json::array()},{"activeFile",""},{"ignored",json::array()}};
    auto app=read_config(dir,L"app.json",warnings),tp=read_config(dir,L"templates.json",warnings),daily=read_config(dir,L"daily-notes.json",warnings);
    result["newLocation"]=str(app,"newFileLocation");result["newFolder"]=relative(str(app,"newFileFolderPath"));result["templates"]=relative(str(tp,"folder"));
    result["templateDate"]=str(tp,"dateFormat");result["templateTime"]=str(tp,"timeFormat");
    result["dailyFolder"]=relative(str(daily,"folder"));result["dailyFormat"]=str(daily,"format");result["dailyTemplate"]=relative(str(daily,"template"));
    result["hasDailyConfig"]=fs::is_regular_file(dir/L"daily-notes.json");
    result["updateLinks"]=app.is_object() && app.contains("alwaysUpdateLinks")&&app["alwaysUpdateLinks"]==true;
    if(app.contains("userIgnoreFilters")&&app["userIgnoreFilters"].is_array())
        for(auto& v:app["userIgnoreFilters"])if(v.is_string())result["ignored"].push_back(v);
    auto bk=read_config(dir,L"bookmarks.json",warnings);if(bk.contains("items"))bookmarks(bk["items"],result["bookmarks"]);
    auto space=read_config(dir,L"workspace.json",warnings);if(space.contains("main"))tabs(space["main"],str(space,"active"),result);
    auto core=read_config(dir,L"core-plugins.json",warnings);if(core.is_array())result["core"]=core;
    else if(core.is_object())for(auto it=core.begin();it!=core.end();++it)if(it.value()==true)result["core"].push_back(it.key());
    auto plugins=read_config(dir,L"community-plugins.json",warnings);if(plugins.is_array())for(auto& v:plugins)if(v.is_string())result["plugins"].push_back(v);
    result["warnings"]=std::move(warnings);
    return result.dump(-1,' ',false,json::error_handler_t::replace);
}
}
