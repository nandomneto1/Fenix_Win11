(() => {
  "use strict";
  const element = (tag, text) => {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    return e;
  };
  function button(text, fn) {
    const b = element("button", text);
    b.type = "button"; b.className = "button outline"; b.onclick = fn;
    return b;
  }
  let dialog;
  async function open(note) {
    if (dialog?.open) return;
    const box = dialog = element("dialog"); box.className = "brain-workbench atlas-browser";
    box.setAttribute("aria-label", "Knowledge Atlas");
    const head = element("header"); head.append(element("h2","Knowledge Atlas"),button("Close",()=>box.close()));
    const search = element("input"); search.type="search"; search.placeholder="Find a group, note or path"; search.setAttribute("aria-label","Find in Atlas");
    const extras = element("input"); extras.type="checkbox";
    const label = element("label"); label.className="atlas-check"; label.append(extras,document.createTextNode("Include technical excerpts"));
    const trail=element("nav"), list=element("div"), paging=element("div"), message=element("p");
    trail.className="wb-line"; trail.setAttribute("aria-label","Atlas location"); list.className="atlas-items"; paging.className="wb-line"; message.setAttribute("role","status");
    const layout=element("details"), map=element("canvas"); layout.append(element("summary","Saved Atlas map"),map);layout.hidden=true;
    map.width=1000; map.height=440;map.setAttribute("aria-label","Select a point to visit its Atlas branch");
    const assign=button("Assign open note here",save);assign.hidden=true;
    box.append(head,search,label,layout,trail,message,list,paging,assign);box.onclose=()=>box.remove();
    document.body.append(box);box.showModal();
    let items=new Map(), children=new Map(), parent=new Map(), coords=new Map(), here="", page=0, revision="", saving=false;
    const isExcerpt=n=>n[3]==="source_excerpt" || /(?:^|\/)Technical Excerpts(?:\/|$)/i.test(n[2])||n[1]==="Technical Excerpts";
    const crumb=(id)=>{const path=[],seen=new Set();while(items.has(id)&&!seen.has(id)){seen.add(id);path.unshift(id);id=parent.get(id);}return path;};
    function visit(id){here=id;page=0;search.value="";render();}
    function follow(n){if(n[4]||!n[2])return visit(n[0]);box.close();return window.brainOpenNote(n[2]);}
    function render(){
      const q=search.value.toLocaleLowerCase().trim();
      const results=(q?[...items.values()].filter(n=>(n[1]+"\n"+n[2]+"\n"+n[0]).toLocaleLowerCase().includes(q)):
        (children.get(here)||[]).map(id=>items.get(id))).filter(n=>extras.checked||!isExcerpt(n));
      results.sort((a,b)=>Number(b[4])-Number(a[4])||a[1].localeCompare(b[1]));
      trail.replaceChildren(button("Atlas",()=>visit("")));
      for(const id of crumb(here))trail.append(button(items.get(id)[1],()=>visit(id)));
      page=Math.max(0,Math.min(page,Math.ceil(results.length/60)-1));
      message.textContent=results.length+(q?" matching items":" items in this branch")+" · "+items.size+" in the Atlas";
      list.replaceChildren();
      for(const n of results.slice(page*60,(page+1)*60)){
        const b=button(n[1],()=>follow(n));b.title=n[2]||n[1];
        const meta=element("small",n[4]?n[3]+" · "+(children.get(n[0])||[]).length:n[2]||n[3]);
        const row=element("div");row.append(b,meta);
        if(n[4] && /\.md$/i.test(n[2]))row.append(button("Open note",()=>{box.close();window.brainOpenNote(n[2]);}));
        list.append(row);
      }
      paging.replaceChildren();
      if(results.length>60){
        const prev=button("Previous",()=>{page--;render();}),next=button("Next",()=>{page++;render();});
        prev.disabled=page===0;next.disabled=(page+1)*60>=results.length;
        paging.append(prev,element("span",(page+1)+" / "+Math.ceil(results.length/60)),next);
      }
      const n=items.get(here);assign.hidden=!note||!n?.[4]||n[3]==="root"||!!q;
      assign.textContent="Assign "+note.split("/").pop()+" here";assign.disabled=saving;
      if(layout.open)draw();
    }
    let dots=[];
    function draw(){
      const shown=[...coords].filter(([id])=>items.has(id)&&(extras.checked||!isExcerpt(items.get(id))));
      if(!shown.length)return;
      let x0=Infinity,x1=-Infinity,y0=Infinity,y1=-Infinity;
      for(const [,p] of shown){x0=Math.min(x0,p[0]);x1=Math.max(x1,p[0]);y0=Math.min(y0,p[1]);y1=Math.max(y1,p[1]);}
      const scale=Math.min(970/Math.max(1,x1-x0),410/Math.max(1,y1-y0));
      dots=shown.map(([id,p])=>({id,x:500+(p[0]-(x0+x1)/2)*scale,y:220+(p[1]-(y0+y1)/2)*scale}));
      const c=map.getContext("2d");c.clearRect(0,0,map.width,map.height);
      for(const d of dots){c.fillStyle=items.get(d.id)[4]?"#365bc1":"#688b78";c.beginPath();c.arc(d.x,d.y,items.get(d.id)[4]?3:1.5,0,2*Math.PI);c.fill();}
      const selected=dots.find(d=>d.id===here);if(selected){c.strokeStyle="#dc6e35";c.lineWidth=3;c.beginPath();c.arc(selected.x,selected.y,6,0,2*Math.PI);c.stroke();}
    }
    map.onclick=e=>{const r=map.getBoundingClientRect(),x=(e.clientX-r.left)*map.width/r.width,y=(e.clientY-r.top)*map.height/r.height;
      let best,dist=144;for(const d of dots){const dd=(d.x-x)**2+(d.y-y)**2;if(dd<dist){best=d;dist=dd;}}if(best)follow(items.get(best.id));};
    layout.ontoggle=()=>{if(layout.open)draw();};
    async function load(){
      const data=await window.brain.call("graph.atlasIndex");revision=data.revision;
      items=new Map(data.nodes.map(n=>[n[0],n]));parent=new Map();children=new Map();coords=new Map(Object.entries(data.positions||{}));
      for(const [a,b] of data.hierarchy){if(!items.has(a)||!items.has(b)||parent.has(b))continue;parent.set(b,a);if(!children.has(a))children.set(a,[]);children.get(a).push(b);}
      children.set("",[...items.keys()].filter(id=>!parent.has(id)));
      layout.hidden=!coords.size;render();
    }
    async function save(){
      if(saving||!items.has(here))return;
      if(!window.confirm("Assign "+note+" to "+items.get(here)[1]+"? This updates atlas.json and saves its previous version in .ia-brain/atlas-history."))return;
      saving=true;assign.disabled=true;
      try{await window.brain.call("graph.atlasAssign",{path:note,parent:here,revision});await load();message.textContent="Assigned "+note+" to "+items.get(here)[1]+".";}
      catch(e){message.textContent=e.message||String(e);}
      finally{saving=false;assign.disabled=false;}
    }
    search.oninput=()=>{page=0;render();};extras.onchange=()=>{page=0;render();};
    try{message.textContent="Opening Atlas…";await load();search.focus();}
    catch(e){message.textContent="Could not open graphify-out/atlas.json. "+(e.message||e);search.disabled=extras.disabled=true;}
  }
  window.BrainAtlas={open};
})();
