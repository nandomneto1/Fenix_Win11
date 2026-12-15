#include "retrieval.hpp"
#include "host_util.hpp"
#include <winsqlite/winsqlite3.h>
#include <iostream>
#include <vector>

using namespace brain;
static void check(bool ok,const char* why){if(!ok)throw std::runtime_error(why);}
static void write(const fs::path& p,const std::string& s){fs::create_directories(p.parent_path());std::ofstream out(p,std::ios::binary);out<<s;if(!out)throw std::runtime_error("Test write failed");}
static void sql(const fs::path& p,const std::string& script){fs::create_directories(p.parent_path());sqlite3* db=nullptr;auto path=utf8(p.wstring());check(sqlite3_open(path.c_str(),&db)==SQLITE_OK,"open database");char* err=nullptr;auto rc=sqlite3_exec(db,script.c_str(),nullptr,nullptr,&err);std::string msg=err?err:"";sqlite3_free(err);sqlite3_close(db);if(rc!=SQLITE_OK)throw std::runtime_error(msg);}
static std::string stamp(const fs::path& p){WIN32_FILE_ATTRIBUTE_DATA a{};GetFileAttributesExW(p.c_str(),GetFileExInfoStandard,&a);ULARGE_INTEGER t{},s{};t.HighPart=a.ftLastWriteTime.dwHighDateTime;t.LowPart=a.ftLastWriteTime.dwLowDateTime;s.HighPart=a.nFileSizeHigh;s.LowPart=a.nFileSizeLow;return std::to_string(s.QuadPart)+":"+std::to_string((t.QuadPart-116444736000000000ULL)*100);}
int main(){
    auto root=fs::temp_directory_path()/(L"ia-brain-retrieval-"+std::to_wstring(GetCurrentProcessId())+L"-"+std::to_wstring(GetTickCount64()));
    struct Cleanup{fs::path path;~Cleanup(){std::error_code ignored;fs::remove_all(path,ignored);}} cleanup{root};
    try{
        auto api=[&](const std::string& cmd,json request=json::object()){return json::parse(retrieval_request(root,"retrieval."+cmd,request.dump()));};
        write(root/L"A.md","# Fern study\n\n## Findings\nFronds change with rainfall.\n");
        write(root/L"B.md","# Moss study\n\n## Summary\nMoss near ferns.\n");
        write(root/L"Records/Conversations/C.md","# Fern study\n\nObservations of moss.\n");
        write(root/L"radio-interference example.md","# Ignored synthetic fixture\n");
        write(root/L".backups/D.md","# Ignored fixture\n");
        auto built=api("rebuild");check(built["documents"]==3,"Only eligible documents");auto keyword=api("search",{{"query","'rainfall'"}});check(keyword["results"].size()==1&&keyword["results"][0]["line"]==4,"Passage with correct line");
        auto exact=api("search",{{"query","Férn study?"}});check(exact["results"][0]["path"]=="A.md"&&exact["results"][1]["path"]=="Records/Conversations/C.md","Exact titles prioritize topic");
        auto current=api("freshness");check(current["changed"]==0&&current["new"]==0,"Index freshness");
        write(root/L"New.md","# New\n");write(root/L"B.md","# Fresh title\n");auto stale=api("freshness");check(stale["new"]==1&&stale["changed"]==1,"Changed and new notes");
        auto index=root/L"graphify-out/english-retrieval.sqlite",vec=root/L"graphify-out/meaning-vectors.sqlite";
        sql(index,"CREATE TABLE documents(id TEXT PRIMARY KEY,path TEXT UNIQUE,title TEXT,area TEXT,state TEXT,route INTEGER);CREATE TABLE passages(id INTEGER PRIMARY KEY,doc TEXT,line INT,section TEXT,body TEXT);CREATE TABLE aliases(label TEXT,alias TEXT COLLATE NOCASE);CREATE VIRTUAL TABLE lexical USING fts5(title,area,section,body);INSERT INTO documents VALUES('a','A.md','Fern study','Garden','[]',0),('b','B.md','Moss','Garden','[]',0),('x','radio-interference example.md','Ignored','Garden','[]',0);INSERT INTO passages VALUES(1,'a',4,'Summary','Fern result'),(2,'b',5,'Findings','Peat under moss'),(3,'x',2,'Summary','Excluded fixture');INSERT INTO lexical(rowid,title,area,section,body) SELECT p.id,d.title,d.area,p.section,p.body FROM documents d JOIN passages p ON d.id=p.doc;INSERT INTO aliases VALUES('peat','bog');");
        auto alias=api("search",{{"query","bog"}});check(alias["results"][0]["path"]=="B.md","Imported alias expansion");
        check(api("search",{{"query","Excluded"}})["results"].empty(),"Excluded fields stay hidden");
        sql(vec,"CREATE TABLE generation(source_stamp TEXT);CREATE TABLE notes(id INTEGER PRIMARY KEY,source_id TEXT);CREATE TABLE features(note INTEGER,feature INTEGER,weight REAL);INSERT INTO generation VALUES('"+stamp(index)+"');INSERT INTO notes VALUES(1,'a'),(2,'b'),(3,'x');INSERT INTO features VALUES(1,1,1.0),(2,1,0.75),(3,1,0.95);");
        auto related=api("related",{{"path","A.md"}});check(related["results"].size()==1&&related["results"][0]["score"]==0.75&&related["results"][0]["path"]=="B.md","Sparse graph neighbors");
        sql(vec,"UPDATE generation SET source_stamp='stale';");auto old=api("related",{{"path","A.md"},{"query","peat"}});check(old["method"]=="FTS5 BM25"&&old.contains("message"),"Stale vectors fall back with provenance");
        sql(index,"CREATE TABLE graph_links(source TEXT,target TEXT,relation TEXT,confidence TEXT,record_id TEXT);INSERT INTO graph_links VALUES('a','b','related by meaning','EXTRACTED','fixture-link'),('a','x','related by meaning','EXTRACTED','excluded-link');");
        auto evidence=api("search",{{"query","Fern study"}});
        check(evidence["results"][0]["source_review"].is_array()&&evidence["results"][0]["documentary_links"].size()==1&&evidence["results"][0]["documentary_links"][0]["record"]=="fixture-link","Eligible documentary evidence and source review");
        auto refreshed=api("refreshMeaning");check(refreshed["notes"]==2&&refreshed["pairs"]==1,"Rebuild meaning vectors from eligible links");
        auto after=api("related",{{"path","A.md"}});check(after["results"][0]["path"]=="B.md"&&after["results"][0]["score"].get<double>()>0.99,"Read rebuilt meaning index");
        auto sd=root/L".smart-env";write(sd/L"smart_env.json",R"({"embedding_models":{"default_model_key":"fixture"}})");
        write(sd/L"embedding_models/embedding_models.ajson",R"("embedding_models:fixture":{"model_key":"test-embeddings","provider_key":"synthetic","dims":2,"max_tokens":128},)");
        const std::string fingerprint="mf_1lfg1n7";
        auto entry=[&](int row){return json{{"last_read",{{"hash","ok"}}},{"embedding",{{"default",{{fingerprint,{{"file",fingerprint},{"file_i",row},{"read_hash","ok"}}}}}}}};};
        std::string rows;auto add=[&](std::string path,json value){rows+="\"smart_sources:"+path+"\": "+value.dump()+",\n";};
        auto b=entry(1);b["blocks_data"]["#Findings"]=entry(0);b["blocks_data"]["#Findings"]["lines"]={4,8};
        add("A.md",entry(0));add("B.md",b);add("Records/Conversations/C.md",entry(2));add("radio-interference example.md",entry(0));
        write(sd/L"smart_sources/smart_sources.ajson",rows);write(sd/L"smart_sources/smart_sources_1.ajson","\"smart_sources:Records/Conversations/C.md\":null,\n");
        float vectors[]={1,0,.8f,.6f,1,0},blocks[]={.6f,.8f};
        write(sd/L"smart_sources"/fingerprint,std::string(reinterpret_cast<char*>(vectors),sizeof(vectors)));write(sd/L"smart_blocks"/fingerprint,std::string(reinterpret_cast<char*>(blocks),sizeof(blocks)));
        auto dense=api("smart",{{"path","A.md"}});check(dense["results"].size()==1&&std::abs(dense["results"][0]["score"].get<double>()-.8)<.00001,"Smart Connections source cosine and tombstones");
        auto block=api("smart",{{"path","A.md"},{"scope","blocks"}});check(block["results"][0]["line"]==5&&block["results"][0]["section"]=="#Findings","Smart Connections block citation");
        std::cout<<"Passage rebuild, storage freshness, exact titles, BM25 aliases, path exclusions, sparse vectors, stale fallback, Smart Connections source and block cosine passed.\n";
    }catch(const std::exception& e){std::cerr<<e.what()<<"\n";return 1;}
}
