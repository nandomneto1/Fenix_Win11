(() => {
  "use strict";
  let openDialog;
  const el = (tag, text) => { const item = document.createElement(tag); if (text != null) item.textContent = text; return item; };
  const call = (command, payload = {}) => window.brain.call(command, payload);
  async function open(currentPath = "") {
    if (openDialog?.open) return;
    const dialog = openDialog = el("dialog");
    dialog.className = "retrieval-overlay";
    dialog.setAttribute("aria-label","Vault retrieval");
    document.body.append(dialog);
    const header = el("header"), title = el("h2","Vault retrieval"), close = el("button","Close");
    close.onclick = () => dialog.close();
    header.append(title, close);
    const isBrowser = !window.chrome?.webview && !!window.BrainBrowserVault && !window.BrainLinuxHost;
    const form = el("form"), input=el("input"), run=el("button","Search");
    input.type="search";input.placeholder="Find a passage";input.setAttribute("aria-label","Passage search");run.type="submit";
    form.append(input,run);
    const tools=el("div"), selector=el("select"), methods=el("select"), retrieve=el("button","Find related"), refresh=el("button","Check freshness"), rebuild=el("button","Build passage index");
    tools.className="retrieval-tools";selector.setAttribute("aria-label","Passage index");methods.setAttribute("aria-label","Related-note method");
    function option(parent,value,label){const op=el("option",label);op.value=value;parent.append(op);return op;}
    option(selector,"auto","Automatic index");const imported=option(selector,"vault","Imported vault index"), local=option(selector,"local","AI Brain index");
    option(methods,"meaning","Meaning links");const smartNotes=option(methods,"smart","Smart Connections · notes"),smartBlocks=option(methods,"blocks","Smart Connections · blocks");
    const denseNotes=option(methods,"localNotes","Local BGE · notes"), denseBlocks=option(methods,"localBlocks","Local BGE · passages");
    const rebuildMeaning=el("button","Refresh meaning vectors");
    const embeddings=el("button","Refresh local embeddings"), cancelEmbeddings=el("button","Cancel embedding build");
    cancelEmbeddings.hidden=true;
    tools.append(selector,refresh,rebuild,rebuildMeaning,embeddings,cancelEmbeddings);
    const links=el("div");links.className="retrieval-tools";links.append(methods,retrieve);
    const status=el("p"),list=el("section");status.setAttribute("role","status");list.className="retrieval-results";
    const embeddingState=el("p");embeddingState.hidden=true;embeddingState.setAttribute("role","status");
    dialog.append(header,form,tools,embeddingState,links,status,list);let version=0,jobId=null,watch=0;
    dialog.addEventListener("close",()=>{++version;dialog.remove();if(openDialog===dialog)openDialog=null;},{once:true});
    function busy(yes){for(const b of [run,refresh,rebuild,rebuildMeaning,retrieve])b.disabled=yes||(b===retrieve&&!currentPath);}
    async function operation(fn){
      const id=++version;busy(true);try{const value=await fn();if(!dialog.open||id!==version)return;return value;}
      catch(e){if(dialog.open&&id===version)status.textContent=e.message||String(e);}
      finally{if(dialog.open&&id===version)busy(false);}
    }
    function show(result){
      list.replaceChildren();const rows=result.results||[];
      status.textContent=[result.method,(result.model||""),rows.length+" result"+(rows.length===1?"":"s"),result.message].filter(Boolean).join(" · ");
      for(const row of rows){
        const card=el("article"),link=el("button",row.title||row.path);link.className="retrieval-source";
        link.onclick=async()=>{
          if(!window.brainOpenNote)return;
          try{
            await window.brainOpenNote(row.path);dialog.close();
            const line=Number(row.line);
            if(line>1&&typeof window.brainGoToLine==="function")window.brainGoToLine(line);
          }catch(e){status.textContent=e.message||String(e);}
        };
        card.append(link,el("small",[row.path,row.line?"line "+row.line:"",row.section].filter(Boolean).join(" · ")));
        const detail=[row.reason,typeof row.score==="number"?row.score.toFixed(3):null].filter(Boolean).join(" · ");
        if(detail)card.append(el("small",detail));
        if(row.text||row.snippet)card.append(el("p",row.text||row.snippet));
        const refs=row.documentary_links||[];
        const review=row.source_review;
        const reviewText=typeof review==="string"?review:Array.isArray(review)?review.map(v=>typeof v==="string"?v:JSON.stringify(v)).join(", "):review&&typeof review==="object"?Object.entries(review).map(([k,v])=>k+" "+(typeof v==="string"?v:JSON.stringify(v))).join(" · "):"";
        if(refs.length||reviewText){
          const details=el("details");details.append(el("summary","Source evidence"));
          if(reviewText)details.append(el("small",reviewText));
          for(const ref of refs){
            const item=el("button",ref.path);item.className="retrieval-source";
            item.onclick=async()=>{try{await window.brainOpenNote(ref.path);dialog.close();}catch(e){status.textContent=e.message||String(e);}};
            details.append(item,el("small",[ref.confidence,ref.relation,ref.record].filter(Boolean).join(" · ")));
          }
          card.append(details);
        }
        list.append(card);
      }
    }
    form.onsubmit=e=>{e.preventDefault();const query=input.value.trim();if(!query)return;status.textContent="Searching…";operation(async()=>{
      const result=isBrowser?await call("search",{query,limit:12}):await call("retrieval.search",{query,index:selector.value,limit:12});
      return Object.assign({method:"Browser text search"},result);
    }).then(r=>{if(r)show(r);});};
    retrieve.onclick=()=>{if(!currentPath)return;status.textContent="Finding related notes…";operation(async()=>{
      if(isBrowser)return Object.assign({method:"Related terms"},await call("related",{path:currentPath,limit:12}));
      const localMethod=methods.value.startsWith("local");
      return call(localMethod?"retrieval.localNeighbors":methods.value==="meaning"?"retrieval.related":"retrieval.smart",{path:currentPath,scope:["blocks","localBlocks"].includes(methods.value)?"blocks":"notes",index:selector.value,limit:12});
    }).then(r=>{if(r)show(r);});};
    refresh.onclick=()=>{status.textContent="Comparing paths and file dates…";operation(()=>call("retrieval.freshness",{index:selector.value})).then(r=>{
      if(r)status.textContent=r.available?r.new+" new · "+r.changed+" changed · "+r.missing+" missing. "+r.precision+".":"Build a passage index first.";
    });};
    rebuild.onclick=()=>{status.textContent="Indexing Markdown passages in this vault…";operation(()=>call("retrieval.rebuild")).then(r=>{
      if(r){selector.value="local";local.disabled=false;status.textContent="Indexed "+r.passages+" passages in "+r.documents+" documents. Skipped "+r.skipped+" files.";}});};
    rebuildMeaning.onclick=()=>{status.textContent="Rebuilding normalized vectors from curated links…";operation(()=>call("retrieval.refreshMeaning")).then(r=>{
      if(r)status.textContent="Refreshed "+r.notes+" note vectors from "+r.pairs+" distinct links.";
    });};
    async function observe(job){
      const generation=++watch;
      for(;;){
        if(generation!==watch||!job||job.phase==="idle")return;
        jobId=job.id;
        if(dialog.open){
          embeddingState.hidden=false;cancelEmbeddings.hidden=!job.running;embeddings.disabled=job.running;
          if(job.running)embeddingState.textContent=job.total?"Encoding "+job.done+" of "+job.total+" notes and passages…":"Preparing the local model…";
          else if(job.phase==="done"){
            embeddingState.textContent=job.done+" vectors ready · "+job.encoded+" newly encoded · "+job.reused+" reused.";
            denseNotes.disabled=denseBlocks.disabled=false;local.disabled=false;methods.value="localNotes";
          }else embeddingState.textContent=job.error||"Embedding build cancelled.";
        }
        if(!job.running)return;
        await new Promise(resolve=>setTimeout(resolve,850));
        try{job=await call("retrieval.embeddingProgress",{id:job.id});}
        catch(e){if(dialog.open)embeddingState.textContent=e.message||String(e);return;}
      }
    }
    embeddings.onclick=async()=>{
      embeddings.disabled=true;embeddingState.hidden=false;embeddingState.textContent="Preparing passages for offline encoding…";
      try{await observe(await call("retrieval.embeddingStart"));}
      catch(e){embeddingState.textContent=e.message||String(e);}
      finally{if(dialog.open)embeddings.disabled=false;}
    };
    cancelEmbeddings.onclick=async()=>{if(jobId!=null){
      try{await observe(await call("retrieval.embeddingCancel",{id:jobId}));}
      catch(e){embeddingState.textContent=e.message||String(e);}
    }};
    dialog.showModal();input.focus();retrieve.disabled=!currentPath;
    if(isBrowser){tools.hidden=true;methods.hidden=true;status.textContent="Browser storage provides text search and related terms. The desktop app also reads SQLite passage indexes and cached embeddings.";return;}
    const info=await operation(()=>call("retrieval.status"));
    if(!info)return;imported.disabled=!info.vault;local.disabled=!info.local;rebuildMeaning.hidden=!info.vault;smartNotes.disabled=smartBlocks.disabled=!info.smart;
    denseNotes.disabled=denseBlocks.disabled=!info.embeddings;embeddings.hidden=!info.encoder;
    status.textContent=info.vault?"Imported passage index available.":info.local?"AI Brain passage index available.":"Build a passage index to search this vault by passage.";
    if(info.encoder){try{const job=await call("retrieval.embeddingProgress");if(job.running)observe(job);}catch(e){status.textContent=e.message||String(e);}}
  }
  window.BrainRetrieval={open};
})();
