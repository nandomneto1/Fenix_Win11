#include "host_util.hpp"
#include "graphify.hpp"
#include "vault.hpp"
#include "code_index.hpp"
#include "concepts.hpp"
#include "workbench.hpp"
#include "profile.hpp"
#include "retrieval.hpp"
#include "sync.hpp"
#include <iostream>
#include <chrono>

int wmain(int argc, wchar_t** argv){
    using namespace brain;
    if(argc>=2&&(std::wstring_view(argv[1])==L"--graphify"||std::wstring_view(argv[1])==L"--graphify-mcp")){
        try{return upstream_console(std::vector<std::wstring>(argv+2,argv+argc),std::wstring_view(argv[1])==L"--graphify-mcp");}
        catch(const std::exception& e){std::cerr<<e.what()<<"\n";return 1;}
    }
    if(argc<3){
        std::cerr<<"Usage: IA Brain CLI.exe <vault-folder> <command> [JSON payload]\nUse - as the command for newline-delimited JSON requests on stdin.\n";
        return 2;
    }
    try{
        fs::path root=fs::canonical(storage::localFolder(argv[1]));if(!fs::is_directory(root))throw std::runtime_error("Vault folder required.");
        auto run=[&](const std::string& cmd,const json& p){
            if(cmd=="profile")return profile_info(root);
            if(cmd.starts_with("sync."))return sync_request(root,fs::path(wide(p.at("peer").get<std::string>())),cmd,p.dump());
            if(cmd.starts_with("retrieval."))return retrieval_request(root,cmd,p.dump());
            if(cmd=="graph.buildCode")return build_code_index(root,p.dump());
            if(cmd=="graph.buildConcepts")return build_concept_graph(root,p.dump());
            return cmd.starts_with("graph.")?graphify_request(root,cmd,p.dump()):vault_request(root,cmd,p.dump());
        };
        std::string command=utf8(argv[2]);
        if(command=="-"){
            std::string line;
            while(std::getline(std::cin,line))try{
                auto q=json::parse(line);auto started=std::chrono::steady_clock::now();
                auto result=json::parse(run(q.at("command").get<std::string>(),q.value("payload",json::object())));
                auto elapsed=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-started).count();
                std::cout<<json{{"ok",true},{"value",std::move(result)},{"ms",elapsed}}.dump()<<std::endl;
            }catch(const std::exception& e){std::cout<<json{{"ok",false},{"error",e.what()}}.dump()<<std::endl;}
        }else{auto p=argc>3?json::parse(utf8(argv[3])):json::object();std::cout<<run(command,p)<<"\n";}
        return 0;
    }catch(const std::exception& e){std::cerr<<e.what()<<"\n";return 1;}
}
