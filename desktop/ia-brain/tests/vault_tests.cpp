#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include "vault.hpp"
#include "cloud_files.hpp"
#include "json.hpp"
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace fs=std::filesystem;
using nlohmann::json;
using std::string;
void require(bool condition,const char* message) {
    if(!condition) throw std::runtime_error(message);
}
struct TemporaryVault {
    fs::path root;
    TemporaryVault() {
        auto base=fs::canonical(fs::temp_directory_path());
        for(unsigned sequence=0;sequence<100;++sequence) {
            root=base/(L"ia-brain-vault-test-"+std::to_wstring(GetCurrentProcessId())+L"-"+std::to_wstring(GetTickCount64())+L"-"+std::to_wstring(sequence));
            if(fs::create_directory(root)) return;
        }
        throw std::runtime_error("Could not allocate test vault.");
    }
    ~TemporaryVault() {
        std::error_code ec;
        if(root.parent_path()==fs::canonical(fs::temp_directory_path(),ec) &&
            root.filename().wstring().starts_with(L"ia-brain-vault-test-")) fs::remove_all(root,ec);
    }
    json run(const string& cmd,const json& args=json::object()) {
        try {return json::parse(brain::vault_request(root,cmd,args.dump()));}
        catch(const std::exception& e) {throw std::runtime_error(cmd+" "+args.dump()+": "+e.what());}
    }
    void denied(const string& cmd,const json& args) {
        bool rejected=false;
        try {run(cmd,args);} catch(const std::exception&) {rejected=true;}
        require(rejected,"Expected request to be rejected.");
    }
};
static string read_bytes(const fs::path& path) {
    std::ifstream input(path,std::ios::binary);
    if(!input)throw std::runtime_error("Missing note fixture.");
    return {(std::istreambuf_iterator<char>(input)),{}};
}
static void test_move_links() {
    TemporaryVault v;
    fs::create_directory(v.root/L".obsidian");
    std::ofstream(v.root/L".obsidian"/L"app.json")<<R"({"alwaysUpdateLinks":true})";
    v.run("create",{{"path","A/Neighbor.md"},{"content","Original neighbor."}});
    v.run("create",{{"path","B/Neighbor.md"},{"content","Different neighbor."}});
    std::ofstream(v.root/L"A"/L"figure.png",std::ios::binary)<<"fixture";
    const string moving="[[Neighbor#part|near]] [neighbor](Neighbor.md) ![image](figure.png) [[#self]]\r\n";
    auto old=v.run("create",{{"path","A/Old.md"},{"content",moving}});
    v.run("create",{{"path","C/Old.md"},{"content","Namesake."}});
    v.run("create",{{"path","C/Separate.md"},{"content","[[Old]] [own](Old.md)"}});
    auto journal=v.run("create",{{"path","C/Journal.md"},{"content","Initial version."}});
    const string bom="\xef\xbb\xbf";
    const string code="`[[A/Old]]` \\[[A/Old]]\r\n~~~text\r\n[code](../A/Old.md)\r\n~~~\r\n    [[A/Old]]\r\n"
                      "\r\n``inline\r\n[[A/Old]]\r\nspan``\r\n[remote](https://example.com/Old.md)\r\n";
    const string before=bom+"---\r\nrelated: \"[[A/Old]]\"\r\n---\r\nExternal revision\r\n"
                        "![[A/Old#^block|label]] [doc](../A/Old.md#Heading \"title\") [angle](<../A/Old.md#X>)\r\n"+code;
    const string expected=bom+"---\r\nrelated: \"[[B/New Name]]\"\r\n---\r\nExternal revision\r\n"
                         "![[B/New Name#^block|label]] [doc](../B/New%20Name.md#Heading \"title\") [angle](<../B/New Name.md#X>)\r\n"+code;
    std::ofstream(v.root/L"C"/L"Journal.md",std::ios::binary|std::ios::trunc)<<before;
    v.run("create",{{"path","Locked.md"},{"content","[[A/Old]]"}});
    HANDLE locked=CreateFileW((v.root/L"Locked.md").c_str(),GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE,
                               nullptr,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr);
    require(locked!=INVALID_HANDLE_VALUE,"Cannot lock fixture.");
    json moved;
    try {moved=v.run("rename",{{"path","A/Old.md"},{"newPath","B/New Name.md"},{"revision",old["revision"]}});}
    catch(...){CloseHandle(locked);throw;}
    CloseHandle(locked);
    auto& report=moved.at("linkUpdate");
    require(report.at("files")==2&&report.at("links")==7&&report.at("skipped").size()==1&&
            report["skipped"][0]["path"]=="Locked.md","Expected a recoverable partial move.");
    require(read_bytes(v.root/L"C"/L"Journal.md")==expected,"Did not preserve exact link markup, heading, BOM or CRLF.");
    require(read_bytes(v.root/L"Locked.md")=="[[A/Old]]"&&
            v.run("resolve",{{"path","Locked.md"},{"target","A/Old"}})["path"]=="B/New Name.md","The locked referrer lost its navigation fallback.");
    require(read_bytes(v.root/L"B"/L"New Name.md")=="[[A/Neighbor#part|near]] [neighbor](../A/Neighbor.md) ![image](../A/figure.png) [[#self]]\r\n",
            "Moving a note changed its outgoing link targets.");
    require(read_bytes(v.root/L"C"/L"Separate.md")=="[[Old]] [own](Old.md)","A namesake's backlinks were rewritten.");
    auto versions=v.run("history.list",{{"path","C/Journal.md"}})["items"];
    require(versions.size()==1&&v.run("history.read",{{"path","C/Journal.md"},{"id",versions[0]["id"]}})["content"]==before.substr(3),
            "The last external revision was not preserved in history.");
    require(v.run("history.list",{{"path","B/New Name.md"}})["items"].size()==1,"The moved note has no original revision.");
    v.denied("save",{{"path",journal["path"]},{"revision",journal["revision"]},{"content","stale overwrite"}});
    TemporaryVault explicit_move;
    auto item=explicit_move.run("create",{{"path","Start.md"},{"content","Example."}});
    explicit_move.run("create",{{"path","Read.md"},{"content","[[Start|example]]"}});
    explicit_move.run("rename",{{"path","Start.md"},{"newPath","Finish.md"},{"revision",item["revision"]},{"updateLinks",true}});
    require(read_bytes(explicit_move.root/L"Read.md")=="[[Finish|example]]","Explicit link editing was ignored.");
}
int main() {
    try {
        TemporaryVault v,other;
        auto target=v.run("create",{{"path","topics/Caf\xc3\xa9.md"},{"content","---\naliases: [Coffee]\ntags:\n - drinks\n---\nRich flavour"}});
        string p="Journal/Today.md";
        auto source=v.run("create",{{"path",p},{"content","[[Coffee|a drink]] [next](../topics/Caf%C3%A9.md#cup) #daily/work\n~~~\n[[missing-code]]\n~~~"}});
        require(source["links"].size()==2,"Expected wiki and Markdown links.");
        require(source["links"][0]["path"]==target["path"] && source["links"][1]["path"]==target["path"],"Links should resolve aliases and relative Unicode paths.");
        require(source["tags"]==json::array({"daily/work"}),"Incorrect inline tags.");
        target=v.run("read",{{"path",target["path"]}});
        require(target["backlinks"].size()==1 && target["backlinks"][0]["path"]==p,"Expected one backlink per source.");
        auto h=v.run("search",{{"query","#drinks FLAVOUR"}});
        require(h["total"]==1 && h["results"][0]["path"]==target["path"],"Tag and text search.");
        require(v.run("graph")["edges"].size()==1,"Graph deduplication.");
        require(v.run("list")["folders"].size()==2,"Folder listing.");
        v.denied("create",{{"path",p},{"content","overwrite"}});
        std::ofstream(v.root/L"Journal/Today.md",std::ios::binary|std::ios::trunc)<<"\xef\xbb\xbf" "External\r\nedit\r\n";
        v.denied("save",{{"path",p},{"revision",source["revision"]},{"content","stale"}});
        source=v.run("read",{{"path",p}});
        require(source["content"]=="External\r\nedit\r\n","External edit should be visible.");
        auto saved=v.run("save",{{"path",p},{"revision",source["revision"]},{"content","Fresh\nedit\n"}});
        require(saved["revision"]!=source["revision"] && saved["content"]=="Fresh\r\nedit\r\n","Preserve newline style.");
        auto history=v.run("history.list",{{"path",p}});
        require(history["items"].size()==1 && history["items"][0]["revision"]==source["revision"],"Save should snapshot its prior revision.");
        auto id=history["items"][0]["id"];
        auto snapshot=v.run("history.read",{{"path",p},{"id",id}});
        require(snapshot["content"]=="External\r\nedit\r\n","Read recovery copy.");
        v.denied("history.restore",{{"path",p},{"id",id},{"revision",source["revision"]}});
        std::ifstream file(v.root/L"Journal/Today.md",std::ios::binary);
        string bytes((std::istreambuf_iterator<char>(file)),{}); file.close();
        require(bytes=="\xef\xbb\xbf" "Fresh\r\nedit\r\n","Preserve UTF-8 BOM.");
        v.denied("rename",{{"path",p},{"newPath",target["path"]},{"revision",saved["revision"]}});
        auto renamed=v.run("rename",{{"path",p},{"newPath","Archive/Entry.md"},{"revision",saved["revision"]}});
        require(!fs::exists(v.root/L"Journal/Today.md") && renamed["path"]=="Archive/Entry.md","Rename should move exactly one file.");
        require(v.run("history.list",{{"path",renamed["path"]}})["items"].size()==1,"History follows a renamed note.");
        auto trashed=v.run("trash",{{"path",renamed["path"]},{"revision",renamed["revision"]}});
        require(v.run("list")["notes"].size()==1 && !fs::exists(v.root/L"Archive/Entry.md"),"Trash hides removed note.");
        require(v.run("trash.list")["items"][0]["trashPath"]==trashed["trashPath"],"Trash lists recoverable item.");
        auto restored=v.run("restore",{{"trashPath",trashed["trashPath"]}});
        require(restored["revision"]==saved["revision"] && fs::exists(v.root/L"Archive/Entry.md"),"Restore original note.");
        auto previous=v.run("history.restore",{{"path",restored["path"]},{"id",id},{"revision",restored["revision"]}});
        require(previous["revision"]==source["revision"] && v.run("trash.list")["items"].empty(),"Restore previous note bytes.");
        v.run("mkdir",{{"path","a/b"}});
        require(fs::is_directory(v.root/L"a/b"),"Nested folder creation.");
        for(auto bad:{"../secret.md","C:/outside.md","x/../secret.md","x.md:more","NUL.md",".obsidian/test.md","trailing./x.md"})
            v.denied("create",{{"path",bad}});
        v.denied("restore",{{"trashPath",".trash/IA Brain V1/aaaaaaaaaaaaaaaaaaaaaaaa/../bad.md"}});
        auto canvas=v.run("document.write",{{"path","Board.canvas"},{"revision",nullptr},{"content",R"({"nodes":[],"edges":[]})"}});
        require(v.run("list")["files"].size()==1 && v.run("document.read",{{"path","Board.canvas"}})["revision"]==canvas["revision"],"Canvas round trip.");
        v.denied("document.write",{{"path","Board.canvas"},{"revision",canvas["revision"]},{"content","{}"}});
        TemporaryVault moves;
        auto target_before=moves.run("create",{{"path","Old.md"},{"content","Original target\n"}});
        auto referring=moves.run("create",{{"path","Journal/Links.md"},{"content","[[Old#Heading|old]] [note](../Old.md)"}});
        auto moved=moves.run("rename",{{"path","Old.md"},{"newPath","New Place/Topic.md"},{"revision",target_before["revision"]}});
        auto after=moves.run("read",{{"path",referring["path"]}});
        require(after["revision"]==referring["revision"] && after["links"].size()==2 &&
                after["links"][0]["path"]==moved["path"] && after["links"][1]["path"]==moved["path"],"Rename redirects without rewriting referring documents.");
        v.run("list"); // Switch the active index to force an independent reload.
        require(moves.run("resolve",{{"path","Journal/Links.md"},{"target","Old"}})["path"]==moved["path"],"Redirects persist across vault switches.");
        auto hidden=moves.run("trash",{{"path",moved["path"]},{"revision",moved["revision"]}});
        require(moves.run("resolve",{{"path","Journal/Links.md"},{"target","Old"}})["path"].is_null(),"Trashed target must not resolve.");
        moves.run("restore",{{"trashPath",hidden["trashPath"]}});
        auto fresh=moves.run("create",{{"path","Old.md"},{"content","Another file."}});
        require(moves.run("resolve",{{"path","Journal/Links.md"},{"target","Old"}})["path"]==fresh["path"],"A newly created path takes precedence.");
        moves.run("trash",{{"path",fresh["path"]},{"revision",fresh["revision"]}});
        moves.run("rename",{{"path",moved["path"]},{"newPath","Old.md"},{"revision",moved["revision"]}});
        require(moves.run("resolve",{{"path","Journal/Links.md"},{"target","Old"}})["path"]=="Old.md","Renaming back should keep navigation working.");
        auto seed=moves.run("create",{{"path","Fruit.md"},{"content","Citrus orchards grow lemons and oranges. #botany"}});
        moves.run("create",{{"path","Gardening.md"},{"content","Planting citrus orchards and lemon trees. #botany"}});
        moves.run("create",{{"path","Skating.md"},{"content","Blades and ice."}});
        auto related=moves.run("related",{{"path",seed["path"]},{"limit",1}});
        require(related["results"].size()==1 && related["results"][0]["path"]=="Gardening.md" &&
                related["results"][0]["score"]>0 && related["results"][0]["reason"]=="Both notes use #botany","Explainable related notes without explicit links.");
        std::error_code ec;
        fs::create_directory_symlink(other.root,v.root/L"escape",ec);
        if(!ec) {
            v.denied("create",{{"path","escape/leak.md"}});
            require(!fs::exists(other.root/L"leak.md"),"Link containment.");
        }
        fs::remove(v.root/L"Archive/Entry.md");
        require(v.run("refresh")["notes"].size()==1,"Refresh removes external deletions.");
        using A=brain::storage::Availability;
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_NORMAL,0)==A::local);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_REPARSE_POINT,IO_REPARSE_TAG_CLOUD)==A::local);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT,IO_REPARSE_TAG_CLOUD_F)==A::local);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,IO_REPARSE_TAG_CLOUD_5)==A::needsDownload);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_OFFLINE,IO_REPARSE_TAG_CLOUD)==A::needsDownload);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_RECALL_ON_OPEN,0)==A::needsDownload);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_REPARSE_POINT,IO_REPARSE_TAG_SYMLINK)==A::blocked);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT,IO_REPARSE_TAG_MOUNT_POINT)==A::blocked);
        static_assert(brain::storage::classify(FILE_ATTRIBUTE_REPARSE_POINT,0)==A::blocked);
        TemporaryVault curated;
        fs::create_directories(curated.root/L"graphify-out");std::ofstream(curated.root/L"graphify-out/atlas.json")<<"{}";
        std::ofstream(curated.root/L"graphify-out/english-retrieval.sqlite")<<"fixture";
        fs::create_directory(curated.root/L"badusb");std::ofstream(curated.root/L"badusb/Fake.md")<<"synthetic unindexed term";
        std::ofstream(curated.root/L"EMP.md")<<"synthetic unindexed term";
        std::ofstream(curated.root/L"Welcome.md")<<"eligible content";
        auto curated_list=curated.run("list");
        if(curated_list["notes"].size()!=1 || curated_list["notes"][0]["path"]!="Welcome.md")
            throw std::runtime_error("Unexpected curated listing: "+curated_list.dump());
        require(curated.run("search",{{"query","unindexed"}})["total"]==0,"Excluded material was indexed.");
        curated.denied("read",{{"path","badusb/Fake.md"}});
        curated.denied("history.list",{{"path","EMP.md"}});
        curated.denied("create",{{"path","badusb/New.md"},{"content","fixture"}});
        bool forbidden=false;try{brain::safe_vault_path(curated.root,"EMP.md");}catch(...){forbidden=true;}
        require(forbidden,"Direct attachment/source path bypassed the profile.");
        test_move_links();
        std::cout<<"Vault tests passed.\n";
        return 0;
    } catch(const std::exception& e) {std::cerr<<e.what()<<'\n';return 1;}
}
