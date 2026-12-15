// Included inside retrieval.cpp's anonymous namespace to share the guarded vault paths and SQLite wrappers.
const fs::path denseIndex=L".ia-brain/retrieval/embeddings.sqlite";
const char* denseSpace="TaylorAI/bge-micro-v2:ed65e360:mean-l2:320:v1";
constexpr size_t denseDims=384;
const fs::path embeddingWorker=L"engine/ia_brain_embeddings.py";

struct ProcessHandle {
    HANDLE h=nullptr;
    ProcessHandle()=default;
    explicit ProcessHandle(HANDLE value):h(value){}
    ProcessHandle(const ProcessHandle&)=delete;
    ~ProcessHandle(){if(h&&h!=INVALID_HANDLE_VALUE)CloseHandle(h);}
};
struct EmbeddingRun {
    fs::path root;
    DirGuard vaultGuard,appGuard,dirGuard;
    TempDb temp;
    ProcessHandle input,process,job;
    bool cancelled=false,finished=false;
    uint64_t id;
    json status;
    EmbeddingRun(const fs::path& vault,uint64_t seq):root(vault),vaultGuard(vault),appGuard(vault/L".ia-brain"),
        dirGuard(vault/L".ia-brain/retrieval"),temp(vault/L".ia-brain/retrieval"),id(seq){}
    ~EmbeddingRun(){
        if(process.h&&WaitForSingleObject(process.h,0)==WAIT_TIMEOUT){
            if(job.h)TerminateJobObject(job.h,ERROR_CANCELLED);
            WaitForSingleObject(process.h,3000);
        }
    }
};
std::unique_ptr<EmbeddingRun> denseRun;
std::mutex denseMutex;
uint64_t denseSeq=0;
bool encoder_available(){
    const auto bin=executable_folder();
    return regular_safe(bin,L"engine/python.exe")&&regular_safe(bin,embeddingWorker)&&
        regular_safe(bin,L"engine/models/bge-micro-v2/model.onnx")&&regular_safe(bin,L"engine/models/bge-micro-v2/tokenizer.json");
}
void launch_embeddings(EmbeddingRun& run){
    const auto bin=executable_folder(),python=bin/L"engine/python.exe",script=bin/embeddingWorker;
    const auto source=run.root/local,destination=run.root/denseIndex;
    if(reparse(destination)||!regular_safe(run.root,local))throw std::runtime_error("Invalid embedding index path.");
    run.input.h=CreateFileW(source.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
    if(run.input.h==INVALID_HANDLE_VALUE)throw std::runtime_error("The passage index is changing. Retry the embedding build.");
    run.job.h=CreateJobObjectW(nullptr,nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};limits.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if(!run.job.h||!SetInformationJobObject(run.job.h,JobObjectExtendedLimitInformation,&limits,sizeof(limits)))throw std::runtime_error("Cannot manage the embedding worker.");
    // All values are canonical Windows filenames with no embedded quotes or trailing separators.
    auto arg=[](const fs::path& p){return L"\""+p.wstring()+L"\"";};
    std::wstring line=arg(python)+L" -I -B -X utf8 "+arg(script)+L" "+arg(source)+L" "+arg(run.temp.path)+L" "+arg(destination);
    STARTUPINFOW si{};si.cb=sizeof(si);PROCESS_INFORMATION pi{};
    if(!CreateProcessW(python.c_str(),line.data(),nullptr,nullptr,FALSE,CREATE_NO_WINDOW|CREATE_SUSPENDED,nullptr,python.parent_path().c_str(),&si,&pi))
        throw std::runtime_error("Cannot start the bundled embedding worker. Windows error "+std::to_string(GetLastError())+".");
    run.process.h=pi.hProcess;ProcessHandle thread(pi.hThread);
    if(!AssignProcessToJobObject(run.job.h,pi.hProcess)||ResumeThread(pi.hThread)==DWORD(-1)){
        TerminateProcess(pi.hProcess,1);throw std::runtime_error("Cannot start the managed embedding job.");
    }
}
json poll_embeddings(EmbeddingRun& run){
    if(run.finished)return run.status;
    const bool running=WaitForSingleObject(run.process.h,0)==WAIT_TIMEOUT;
    json status={{"id",run.id},{"running",running},{"phase","starting"},{"done",0},{"total",0},{"encoded",0},{"reused",0}};
    try{
        Db db(run.temp.path);sqlite3_busy_timeout(db.h,80);
        Stmt q(db,"SELECT phase,done,total,encoded,reused,error FROM status WHERE space=?");q.bind(1,string(denseSpace));
        if(q.row()){status["phase"]=q.str(0);status["done"]=q.num(1);status["total"]=q.num(2);status["encoded"]=q.num(3);status["reused"]=q.num(4);if(!q.str(5).empty())status["error"]=q.str(5);}
    }catch(const std::exception&){if(running&&!run.status.is_null())return run.status;}
    if(!running){
        DWORD exitCode=1;GetExitCodeProcess(run.process.h,&exitCode);
        if(run.cancelled){status["phase"]="cancelled";}
        else if(exitCode!=0||status["phase"]!="done"||status["done"]!=status["total"]){
            status["phase"]="failed";if(!status.contains("error"))status["error"]="The embedding worker stopped with exit code "+std::to_string(exitCode)+".";
        }else{
            try{
                {Db out(run.temp.path);Stmt integrity(out,"PRAGMA quick_check");if(!integrity.row()||integrity.str(0)!="ok")throw std::runtime_error("The new embedding index failed verification.");}
                if(!MoveFileExW(run.temp.path.c_str(),(run.root/denseIndex).c_str(),MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH))
                    throw std::runtime_error("The new embedding index could not replace the previous index.");
                run.temp.path.clear();
            }catch(const std::exception& e){status["phase"]="failed";status["error"]=e.what();}
        }
        // Release the input snapshot as soon as publication or cancellation finishes.
        if(run.input.h&&run.input.h!=INVALID_HANDLE_VALUE){CloseHandle(run.input.h);run.input.h=nullptr;}
        if(!run.temp.path.empty()){
            DeleteFileW(run.temp.path.c_str());
            DeleteFileW((run.temp.path.wstring()+L"-journal").c_str());
        }
        run.dirGuard.close();run.appGuard.close();run.vaultGuard.close();
        run.finished=true;
    }
    run.status=status;return status;
}
json embedding_job(const fs::path& root,const string& command,const json& req){
    std::lock_guard guard(denseMutex);
    if(command=="retrieval.embeddingStart"){
        if(denseRun&&!denseRun->finished){auto current=poll_embeddings(*denseRun);if(current["running"]==true){
            if(denseRun->root==root)return current;
            throw std::runtime_error("An embedding build is running in another vault.");
        }}
        if(!encoder_available())throw std::runtime_error("Keep the engine folder beside the executable to generate embeddings.");
        auto current=freshness(root,json{{"index","local"}});
        if(!current["available"].get<bool>()||current.value("new",0)||current.value("changed",0)||current.value("missing",0))rebuild(root);
        auto next=std::make_unique<EmbeddingRun>(root,++denseSeq);launch_embeddings(*next);denseRun=std::move(next);
    }else if(!denseRun||denseRun->root!=root||(req.contains("id")&&req["id"]!=denseRun->id)){
        return {{"running",false},{"phase","idle"}};
    }else if(command=="retrieval.embeddingCancel"&&!denseRun->finished){
        if(WaitForSingleObject(denseRun->process.h,0)==WAIT_TIMEOUT){denseRun->cancelled=true;TerminateJobObject(denseRun->job.h,ERROR_CANCELLED);}
    }
    return poll_embeddings(*denseRun);
}
bool vector_blob(Stmt& row,int col,std::vector<float>& target){
    if(sqlite3_column_bytes(row.h,col)!=denseDims*sizeof(float))return false;
    auto data=sqlite3_column_blob(row.h,col);if(!data)return false;
    target.resize(denseDims);std::memcpy(target.data(),data,denseDims*sizeof(float));return true;
}
json local_neighbors(const fs::path& root,const json& req){
    string path=req.at("path"),mode=req.value("scope",string("notes"));
    if(mode!="notes"&&mode!="blocks")throw std::runtime_error("Choose notes or passages.");
    if(!eligible(root,path))throw std::runtime_error("Choose an eligible Markdown note.");
    json result={{"method","Local transformer cosine similarity"},{"model","TaylorAI/bge-micro-v2"},{"dimensions",denseDims},{"results",json::array()}};
    if(!regular_safe(root,denseIndex)){result["message"]="Build local embeddings first.";return result;}
    Db db(root/denseIndex);Stmt model(db,"SELECT 1 FROM status WHERE space=? AND phase='done'");model.bind(1,string(denseSpace));
    if(!model.row())throw std::runtime_error("Refresh embeddings to use the current model format.");
    Stmt anchor(db,"SELECT stamp,data FROM vectors WHERE path=? AND kind='note' LIMIT 1");anchor.bind(1,path);
    std::vector<float> origin,target;
    if(!anchor.row()||anchor.str(0)!=stamp(root/wide(path))||!vector_blob(anchor,1,origin)){
        result["message"]="The current note is new or changed. Refresh local embeddings.";return result;
    }
    struct Match{string path,title,section;sqlite3_int64 line;double score;};
    std::vector<Match> hits;
    Stmt rows(db,"SELECT path,stamp,data,title,section,line FROM vectors WHERE kind=? AND path<>? ORDER BY path,line");
    rows.bind(1,string(mode=="notes"?"note":"block"));rows.bind(2,path);
    string prev;bool ok=false;size_t skipped=0;
    while(rows.row()){
        string p=rows.str(0);if(p!=prev){prev=p;ok=eligible(root,p)&&rows.str(1)==stamp(root/wide(p));if(!ok)++skipped;}
        if(!ok||!vector_blob(rows,2,target))continue;
        auto score=cosine(origin,target);if(!std::isfinite(score))continue;
        if(!hits.empty()&&hits.back().path==p){if(hits.back().score>=score)continue;hits.pop_back();}
        hits.push_back({p,rows.str(3),rows.str(4),rows.num(5),score});
    }
    size_t n=std::min(hits.size(),static_cast<size_t>(std::clamp(req.value("limit",8),1,50)));
    std::partial_sort(hits.begin(),hits.begin()+n,hits.end(),[](const Match& a,const Match& b){return a.score==b.score?a.path<b.path:a.score>b.score;});
    for(size_t i=0;i<n;++i){const auto& h=hits[i];result["results"].push_back({{"path",h.path},{"title",h.title},{"section",h.section},{"line",h.line},{"score",h.score},{"reason",mode=="notes"?"Locally encoded note":"Closest locally encoded passage"}});}
    if(skipped)result["message"]=std::to_string(skipped)+" changed or unavailable notes skipped. Refresh local embeddings to update the index.";
    return result;
}
