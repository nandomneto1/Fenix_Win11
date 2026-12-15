#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "sync.hpp"
#include "profile.hpp"
#include "host_util.hpp"
#include <iostream>

using namespace brain;
static void expect(bool condition,const char* text) { if(!condition)throw std::runtime_error(text); }
struct Fixture {
    fs::path base,local,peer,third;
    Fixture() {
        base=fs::canonical(fs::temp_directory_path())/(L"ia-brain-sync-check-"+std::to_wstring(GetCurrentProcessId())+L"-"+std::to_wstring(GetTickCount64()));
        if(!fs::create_directory(base))throw std::runtime_error("Busy test path.");
        local=base/L"work";peer=base/L"USB";third=base/L"laptop";
        fs::create_directory(local);fs::create_directory(peer);fs::create_directory(third);
    }
    ~Fixture() {
        std::error_code ec;
        if(base.parent_path()==fs::canonical(fs::temp_directory_path(),ec)&&base.filename().wstring().starts_with(L"ia-brain-sync-check-")) fs::remove_all(base,ec);
    }
};
void put(const fs::path& dir,const fs::path& name,const std::string& text) {
    auto p=dir/name;fs::create_directories(p.parent_path());std::ofstream file(p,std::ios::binary|std::ios::trunc);file.write(text.data(),text.size());
    if(!file)throw std::runtime_error("Fixture write failed.");
}
json req(const fs::path& local,const fs::path& peer,const char* command,const json& payload=json::object()) {
    return json::parse(sync_request(local,peer,command,payload.dump()));
}
template<class F> void rejected(F fn) {
    try{fn();}catch(const std::exception&){return;}
    throw std::runtime_error("A guarded sync operation unexpectedly succeeded.");
}
json apply(const fs::path& l,const fs::path& p,bool config=false,bool atlas=false) {
    auto plan=req(l,p,"sync.preview",{{"includeSettings",config},{"includeAtlas",atlas}});
    return req(l,p,"sync.apply",{{"token",plan["token"]},{"confirmDeletes",true},{"includeSettings",config},{"includeAtlas",atlas}});
}
int main() {
    try {
        Fixture v;
        const fs::path name=L"Journaux/Caf\u00e9 \u65e5.md";const std::string content="# caf\xc3\xa9\r\n";
        put(v.local,name,content);put(v.local,L"keep.md","anchor");put(v.local,L"Assets/photo.png",std::string("\0\1\2\3",4));
        put(v.local,L".obsidian/bookmarks.json","[1]");put(v.local,L".obsidian/plugins/demo/data.json","private");
        put(v.local,L"graphify-out/GRAPH_REPORT.md","generated");put(v.local,L".env","private");
        auto first=req(v.local,v.peer,"sync.preview");
        expect(first.at("changes")==3,"Expected three supported files.");
        expect(!fs::exists(v.local/L".ia-brain")&&!fs::exists(v.peer/name),"Preview wrote to disk.");
        apply(v.local,v.peer);
        expect(read_small(v.peer/name,100)==content,"Unicode filename or CRLF changed.");
        expect(read_small(v.peer/L"Assets/photo.png",100)==std::string("\0\1\2\3",4),"Binary copy failed.");
        expect(!fs::exists(v.peer/L".obsidian")&&!fs::exists(v.peer/L"graphify-out")&&!fs::exists(v.peer/L".env"),"Private/generated data copied.");
        expect(req(v.peer,v.local,"sync.preview").at("changes")==0,"Reverse pair did not recognize shared baseline.");
        auto equalOnBoth=req(v.local,v.peer,"sync.preview");expect(!equalOnBoth.at("needsCheckpoint").get<bool>(),"Identical pair needs unnecessary checkpoint.");
        apply(v.local,v.peer,true);
        expect(read_small(v.peer/L".obsidian/bookmarks.json",32)=="[1]"&&!fs::exists(v.peer/L".obsidian/plugins"),"Settings allowlist failed.");
        put(v.local,name,"left edit");put(v.peer,name,"right edit");
        auto conflict=req(v.local,v.peer,"sync.preview");expect(conflict.at("conflicts")==1,"Concurrent edit was not detected.");
        auto sibling=fs::path(wide(conflict.at("items")[0].at("copy").get<std::string>()));
        apply(v.local,v.peer);auto main=read_small(v.local/name,128),other=read_small(v.local/sibling,128);
        expect(main!=other && ((main=="left edit"&&other=="right edit")||(main=="right edit"&&other=="left edit")),"A divergent version was lost.");
        expect(read_small(v.peer/name,128)==main && read_small(v.peer/sibling,128)==other,"Conflict result did not converge.");
        expect(req(v.local,v.peer,"sync.preview")["changes"]==0,"Retry of conflict generated more copies.");
        put(v.local,name,"stale preview");auto stale=req(v.local,v.peer,"sync.preview");
        put(v.peer,name,"another edit");rejected([&]{req(v.local,v.peer,"sync.apply",{{"token",stale["token"]}});});
        expect(read_small(v.peer/name,64)=="another edit","Stale apply overwrote a newer edit.");apply(v.local,v.peer);
        fs::remove(v.local/L"Assets/photo.png");auto del=req(v.local,v.peer,"sync.preview");
        expect(del.at("deletes")==1,"Missing file did not show up as a guarded deletion.");
        rejected([&]{req(v.local,v.peer,"sync.apply",{{"token",del.at("token")}});});
        expect(fs::exists(v.peer/L"Assets/photo.png"),"Delete proceeded without confirmation.");
        auto result=apply(v.local,v.peer);auto recovery=v.peer/fs::path(wide(result.at("recoveryPath").get<std::string>()))/L"Assets/photo.png";
        expect(!fs::exists(v.peer/L"Assets/photo.png")&&read_small(recovery,128)==std::string("\0\1\2\3",4),"Recovery bytes missing.");
        fs::remove(v.local/name);put(v.peer,name,"edited despite deletion");apply(v.local,v.peer);
        expect(read_small(v.local/name,128)=="edited despite deletion","Edit/delete conflict lost edited content.");
        apply(v.third,v.peer);put(v.third,L"keep.md","new on third device");apply(v.third,v.peer);apply(v.local,v.peer);
        expect(read_small(v.local/L"keep.md",128)=="new on third device","Shared-folder relay failed.");
        // Deleting the contents of an offline-like root must not erase the other side.
        std::vector<fs::path> remove;
        for(auto& e:fs::recursive_directory_iterator(v.third)) {
            auto relative=e.path().lexically_relative(v.third).generic_wstring();
            if(e.is_regular_file()&&!relative.starts_with(L"."))remove.push_back(e.path());
        }
        for(const auto& path:remove)fs::remove(path);
        auto empty=req(v.third,v.peer,"sync.preview");
        expect(empty.at("emptyRecovery")==true&&empty.at("deletes")==0,"Empty peer would cause mass deletion.");
        apply(v.third,v.peer);expect(fs::exists(v.third/name),"Empty side did not recover.");
        rejected([&]{req(v.local,v.local,"sync.preview");});
        fs::create_directory(v.local/L"nested");rejected([&]{req(v.local,v.local/L"nested","sync.preview");});
        auto missing=v.base/L"disconnected";rejected([&]{req(v.local,missing,"sync.preview");});
        expect(!fs::exists(missing),"Offline remote was recreated.");
        // A physically different peer appearing at the same drive path invalidates the token.
        auto remembered=req(v.local,v.peer,"sync.preview");
        fs::rename(v.peer,v.base/L"original USB");fs::create_directory(v.peer);
        rejected([&]{req(v.local,v.peer,"sync.apply",{{"token",remembered.at("token")},{"confirmDeletes",true}});});
        expect(!fs::exists(v.peer/name),"A replacement drive received an old plan.");
        {
            Fixture retry;
            put(retry.local,L"alpha.md","first");put(retry.local,L"obstructed/second.md","second");
            put(retry.peer,L"obstructed","untouched");
            rejected([&]{apply(retry.local,retry.peer);});
            expect(read_small(retry.peer/L"alpha.md",128)=="first"&&read_small(retry.peer/L"obstructed",128)=="untouched","Interrupted sync lost a source or unrelated destination.");
            fs::remove(retry.peer/L"obstructed");apply(retry.local,retry.peer);
            expect(read_small(retry.peer/L"obstructed/second.md",128)=="second"&&req(retry.local,retry.peer,"sync.preview")["changes"]==0,"A partial sync could not be retried.");
        }
        {
            Fixture curated;
            put(curated.local,L"graphify-out/atlas.json","{}");put(curated.local,L"graphify-out/english-retrieval.sqlite","marker");
            put(curated.local,L"badusb/Excluded.md","synthetic");put(curated.local,L"Included.md","allowed");
            put(curated.peer,L"EMP.md","synthetic");
            apply(curated.local,curated.peer);
            expect(fs::exists(curated.peer/L"Included.md")&&!fs::exists(curated.peer/L"badusb")&&!fs::exists(curated.local/L"EMP.md"),"A protected source entered the peer mirror.");
            expect(!fs::exists(curated.peer/L"graphify-out"),"Atlas was transferred without opting in.");
            const std::string graph="{\r\n  \"nodes\": []\r\n}\r\n",positions="{ \"a\": [3, 4] }\n";
            put(curated.local,L"graphify-out/graph.json",graph);
            put(curated.local,L"graphify-out/app/positions.json",positions);
            put(curated.local,L"graphify-out/app/internal.json","private cache");
            auto asked=req(curated.local,curated.peer,"sync.preview",{{"includeAtlas",true}});
            expect(asked.at("changes")==3&&!fs::exists(curated.peer/L".ia-brain"/L"curated-vault-v1"),"Atlas preview scope is incorrect.");
            rejected([&]{req(curated.local,curated.peer,"sync.apply",{{"token",asked["token"]}});});
            apply(curated.local,curated.peer,false,true);
            expect(read_small(curated.peer/L"graphify-out/graph.json",200)==graph&&read_small(curated.peer/L"graphify-out/atlas.json",200)=="{}"&&
                   read_small(curated.peer/L"graphify-out/app/positions.json",200)==positions&&curated_vault(curated.peer),"The second folder lost curated graph data or its profile.");
            expect(!fs::exists(curated.peer/L"graphify-out/english-retrieval.sqlite")&&!fs::exists(curated.peer/L"graphify-out/app/internal.json"),"A generated cache entered the peer.");
            put(curated.local,L"graphify-out/graph.json","left graph");put(curated.peer,L"graphify-out/graph.json","right graph");
            auto graphConflict=req(curated.local,curated.peer,"sync.preview",{{"includeAtlas",true}});expect(graphConflict.at("conflicts")==1,"Diverging graph files were not preserved.");
            apply(curated.local,curated.peer,false,true);
            auto copy=fs::path(wide(graphConflict["items"][0]["copy"].get<std::string>()));
            auto a=read_small(curated.peer/L"graphify-out/graph.json",200),b=read_small(curated.peer/copy,200);
            expect(a!=b&&((a=="left graph"&&b=="right graph")||(a=="right graph"&&b=="left graph")),"A conflicting graph version was lost.");
            apply(curated.peer,curated.third,false,true);
            expect(curated_vault(curated.third)&&!fs::exists(curated.third/L"EMP.md")&&read_small(curated.third/L"graphify-out/graph.json",200)==a,
                   "A third client could not carry the curated vault through the shared folder.");
        }
        std::error_code symlink;
        fs::create_directory_symlink(v.base/L"original USB",v.peer/L"external",symlink);
        if(!symlink) rejected([&]{req(v.local,v.peer,"sync.preview");});
        std::cout<<"PASS folder sync: dry run, Unicode/binary, scope, conflicts, stale revisions, restore, shared-folder relay, missing/replaced/empty drives and overlap guards.\n";
    }catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
}
