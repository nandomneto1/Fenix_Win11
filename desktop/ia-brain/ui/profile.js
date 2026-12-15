(() => {
  "use strict";
  const fmt=(v,n=2)=>String(v).padStart(n,"0");
  function dateFormat(date,pattern){
    const h=date.getHours(),day=date.getDay();
    const parts={YYYY:fmt(date.getFullYear(),4),YY:fmt(date.getFullYear()%100),MMMM:date.toLocaleString("en",{month:"long"}),MMM:date.toLocaleString("en",{month:"short"}),
      MM:fmt(date.getMonth()+1),M:date.getMonth()+1,DD:fmt(date.getDate()),D:date.getDate(),dddd:date.toLocaleString("en",{weekday:"long"}),ddd:date.toLocaleString("en",{weekday:"short"}),d:day,
      HH:fmt(h),H:h,hh:fmt(h%12||12),h:h%12||12,mm:fmt(date.getMinutes()),ss:fmt(date.getSeconds()),A:h<12?"AM":"PM",a:h<12?"am":"pm"};
    return pattern.replace(/\[([^\]]*)\]|YYYY|MMMM|dddd|MMM|ddd|YY|MM|DD|HH|hh|mm|ss|M|D|d|H|h|A|a/g,(t,lit)=>lit??parts[t]);
  }
  function renderTemplate(text,path,profile={},date=new Date()){
    return text.replace(/\{\{\s*(title|date|time)(?::([^}]+))?\s*\}\}/gi,(match,k,format)=>{
      if(k.toLowerCase()==="title")return (path||"").split("/").pop().replace(/\.md$/i,"");
      return dateFormat(date,(format||((k.toLowerCase()==="date"?profile.templateDate:profile.templateTime))||(k.toLowerCase()==="date"?"YYYY-MM-DD":"HH:mm")).trim());
    });
  }
  function open(profile={}){
    const d=document.createElement("dialog");d.className="brain-workbench";const el=(tag,t)=>{const x=document.createElement(tag);x.textContent=t;return x;};
    const h=el("h2","Vault settings and compatibility"),close=el("button","Close");close.className="button outline";close.onclick=()=>d.close();
    const top=el("header","");top.append(h,close);d.append(top);
    const add=(name,value)=>{const p=el("p","");p.append(el("strong",name+"  "),document.createTextNode(value));d.append(p);};
    add("Obsidian settings",profile.hasSettings?"Detected in this vault":"No existing settings found in this vault");
    if(profile.hasSettings){
      add("New note folder",profile.newFolder||"Vault root");
      add("Templates",profile.templates||"Default templates folders");
      add("Imported file bookmarks",String(profile.bookmarks?.length||0));
      add("Open note tabs found",String(profile.tabs?.length||0));
      add("Enabled core features",(profile.core||[]).join(", ")||"None listed");
      for(const name of profile.plugins||[]){
        const match={"english-vault-rag":"Vault retrieval searches cited passages and can rebuild its own index.","smart-connections":"Vault retrieval compares compatible cached embeddings and generates new note and passage embeddings locally."}[name];
        add(name,match||"An equivalent workflow has not been verified.");
      }
      if(profile.warnings?.length)add("Settings needing attention",profile.warnings.join(", "));
    }
    add("Shared folders","Open an already-shared vault directly, or use Folder sync to preview and apply changes to a second copy.");
    add("Graphify engine","The Windows app includes its own Python runtime and Graphify package. The workbench exposes the upstream commands.");
    d.onclose=()=>d.remove();document.body.append(d);d.showModal();
  }
  window.BrainProfile={dateFormat,renderTemplate,open};
})();
