(() => {
  "use strict";
  const supported=/\.(?:c|cc|cpp|cxx|h|hh|hpp|cs|rs|go|swift|kt|java|py|js|jsx|mjs|ts|tsx|rb|php|lua|txt|json|yaml|yml|toml|css|html)$/i;
  const supports=path=>typeof path==="string" && supported.test(path);
  async function open(path) {
    if (!supports(path)) throw Error("This file type does not have a text preview.");
    let text;
    if(window.BrainBrowserVault){
      const io=window.BrainBrowserVault.graphIO();
      const stamp=await io.stamp(path);
      if(stamp==null || Number(String(stamp).split(":")[0])>1024*1024)throw Error("Choose an existing text file smaller than 1 MiB.");
      text=await io.readText(path);
    }else{text=(await window.brain.call("readSource",{path})).content;}
    const dialog=document.createElement("dialog"),header=document.createElement("header"),title=document.createElement("h2");
    dialog.className="source-preview";dialog.style.cssText="width:min(88vw,960px);max-width:96vw;max-height:84vh;overflow:auto";
    title.textContent=path;title.style.cssText="font-size:1rem;overflow-wrap:anywhere;margin:0";
    const close=document.createElement("button");close.className="button outline";close.textContent="Close";close.onclick=()=>dialog.close();
    header.style.cssText="display:flex;align-items:center;justify-content:space-between;gap:2rem";header.append(title,close);
    const pre=document.createElement("pre");pre.style.cssText="overflow:auto;padding:1rem 0;tab-size:4;font:0.85rem/1.6 Consolas,monospace";pre.textContent=text;
    dialog.setAttribute("aria-label","Source preview");dialog.append(header,pre);document.body.append(dialog);
    dialog.addEventListener("close",()=>dialog.remove(),{once:true});dialog.showModal();close.focus();
  }
  window.BrainSource={supports,open};
})();

