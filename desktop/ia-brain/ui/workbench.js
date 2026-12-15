(() => {
  "use strict";
  const presets = [
    ["version","Engine version",[]],["help","All commands and options",[]],
    ["code","Extract local code (AST)",[]],["semantic","Extract documents and code with a model",["Model"]],
    ["query","Query graph",["Question"]],["path","Shortest path",["From","To"]],
    ["explain","Explain node",["Node"]],["affected","Find affected nodes",["Node"]],
    ["hubs","Rank graph hubs",[]],["cluster","Recompute communities locally",[]],
    ["tree","Export interactive tree",[]],["watch","Watch project for code changes",[]],
    ["custom","Advanced command",["Arguments as a JSON array"]]
  ];
  function command(id, vals, provider){
    switch(id){
      case "version":return ["--version"];
      case "help":return ["--help"];
      case "code":return ["extract",".","--code-only","--no-dedup","--no-cluster"];
      case "semantic":return ["extract",".","--backend",provider,...(vals[0]?["--model",vals[0]]:[])];
      case "query":return ["query",vals[0]];
      case "path":return ["path",vals[0],vals[1]];
      case "explain":return ["explain",vals[0]];
      case "affected":return ["affected",vals[0]];
      case "hubs":return ["god-nodes","--top","25","--json"];
      case "cluster":return ["cluster-only",".","--no-label"];
      case "tree":return ["tree"];
      case "watch":return ["watch","."];
      case "custom":{
        const args=JSON.parse(vals[0]||"[]");
        if(!Array.isArray(args)||!args.length||args.some(a=>typeof a!=="string"))throw Error('Enter a JSON array of strings, e.g. ["--help"].');
        return args;
      }
    }
  }
  const make=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
  const call=(c,p={})=>window.brain.call(c,p);
  let opened;
  async function open(){
    if(opened?.open){opened.focus();return;}
    const d=opened=make("dialog");d.className="brain-workbench";d.setAttribute("aria-label","Graphify workbench");
    const heading=make("h2","Graphify workbench"),close=make("button","Close"),top=make("header");
    close.type="button";close.className="button outline";close.onclick=()=>d.close();top.append(heading,close);
    const project=make("code"),choose=make("button","Choose project…"),back=make("button","Use open vault");
    const line=make("div");line.className="wb-line";line.append(project,choose,back);
    const field=make("label","Operation"),select=make("select");
    for(const [id,name] of presets){const o=make("option",name);o.value=id;select.append(o);}field.append(select);
    const form=make("form"),params=make("div"),status=make("p"),output=make("pre");
    output.tabIndex=0;output.setAttribute("aria-label","Engine output");status.setAttribute("role","status");
    const run=make("button","Run"),stop=make("button","Stop job"),tools=make("div");
    run.type="submit";run.className="button primary";stop.type="button";stop.className="button outline";tools.className="wb-line";tools.append(run,stop);
    form.append(field,params,tools);d.append(top,line,form,status,output);document.body.append(d);d.showModal();
    let timer=0,job=0,protectedVault=false,busy=false,inputs=[],backend,submitting=false;
    const fields=()=>{
      params.replaceChildren();inputs=[];const def=presets.find(x=>x[0]===select.value);
      if(select.value==="semantic"){
        const l=make("label","Provider"),s=backend=make("select");
        for(const value of ["ollama","openai","claude","gemini","deepseek","kimi","azure","bedrock","claude-cli"]){const opt=make("option",value);opt.value=value;s.append(opt);}
        l.append(s);params.append(l,make("p","This operation passes project documents to the selected model and writes graphify-out in this project. Hosted providers require their configured credentials."));
      }
      if(select.value==="custom")params.append(make("p","The bundled CLI accepts its upstream commands here. Arguments can change files or contact services according to the command you enter."));
      for(const name of def[2]){
        const l=make("label",name),i=make(select.value==="custom"?"textarea":"input");inputs.push(i);i.required=select.value!=="semantic";
        if(select.value==="custom")i.value='["--help"]';l.append(i);params.append(l);
      }
      if(select.value==="semantic"){
        const model=inputs[0],menu=make("datalist");menu.id="wb-model-options";params.append(menu);model.setAttribute("list",menu.id);
        const load=async()=>{
          const provider=backend.value;menu.replaceChildren();model.value="";
          try{model.value=localStorage.getItem("ia-brain/graphify-model/"+provider)||"";}catch{}
          if(provider!=="ollama")return;
          try{const result=await call("engine.localModels");if(!model.isConnected||backend.value!==provider)return;
            for(const value of result.models){const opt=make("option");opt.value=value;menu.append(opt);}
            if(!model.value&&result.models.length)model.value=result.models[0];
          }catch{}
        };
        backend.onchange=load;load();
      }
      run.disabled=busy||submitting||(protectedVault&&!["version","help"].includes(select.value));
      if(protectedVault&&!busy)status.textContent="This is a curated Atlas. Select another project for upstream graph changes.";
    };
    const upd=r=>{
      job=r.id;busy=!!r.active;stop.disabled=!busy;choose.disabled=back.disabled=busy;run.disabled=busy||submitting||(protectedVault&&!["version","help"].includes(select.value));
      if(r.id){status.textContent=r.active?"Running in "+r.project:r.stopped?"Stopped.":"Finished with exit code "+r.exitCode;const nearEnd=output.scrollTop+output.clientHeight>=output.scrollHeight-32;output.textContent=(r.discardedBytes?"[Earlier output omitted]\n":"")+(r.output||"");if(nearEnd)output.scrollTop=output.scrollHeight;}
    };
    const info=async()=>{const r=await call("engine.info");project.textContent=r.selectedProject;protectedVault=r.curated;fields();upd(r);};
    const report=e=>status.textContent=e.message||String(e);
    select.onchange=fields;stop.onclick=()=>call("engine.stop",{id:job}).then(upd,report);
    choose.onclick=()=>call("engine.choose").then(info,report);back.onclick=()=>call("engine.useVault").then(info,report);
    form.onsubmit=async ev=>{
      ev.preventDefault();if(submitting||busy)return;
      submitting=true;run.disabled=true;
      try{const args=command(select.value,inputs.map(i=>i.value.trim()),backend?.value);const r=await call("engine.run",{args});upd(r);
        if(select.value==="semantic"){try{localStorage.setItem("ia-brain/graphify-model/"+backend.value,inputs[0].value.trim());}catch{}}}
      catch(e){report(e);}finally{submitting=false;run.disabled=busy||(protectedVault&&!["version","help"].includes(select.value));}
    };
    const poll=async()=>{if(!d.open)return;try{if(busy)upd(await call("engine.status"));}catch(e){report(e);}if(d.open)timer=setTimeout(poll,400);};
    d.onclose=()=>{clearTimeout(timer);d.remove();};
    try{await info();poll();}catch(e){run.disabled=choose.disabled=back.disabled=stop.disabled=true;status.textContent="Open IA Brain V1.exe to run the bundled Graphify engine.";}
  }
  window.BrainWorkbench={open};
})();
