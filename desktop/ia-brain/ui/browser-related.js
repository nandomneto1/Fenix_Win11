(() => {
  "use strict";
  const stop=new Set("a an and are as at be by for from has have in into is it its of on or our that the their this to was were will with your uma para que dos das com por the".split(" "));
  const memo=new WeakMap();
  const words=text=>String(text||"").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu)||[];
  function features(note){
    if(memo.has(note))return memo.get(note);
    const terms=new Map(),tags=new Set((note.tags||[]).map(t=>t.toLowerCase()));
    function add(list,weight){for(const w of list)if(!stop.has(w))terms.set(w,Math.min(18,(terms.get(w)||0)+weight));}
    add(words((note.text||note.folded||"").slice(0,9000)),1);
    add(words(note.title),6);add(words((note.aliases||[]).join(" ")),4);
    for(const tag of tags)terms.set("#"+tag,12);
    const result={terms:new Map([...terms].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,100)),tags};
    memo.set(note,result);return result;
  }
  async function related(notes,p){
    const current=notes.get(p.path);if(!current)return {results:[]};
    const source=features(current),df=new Map(),rows=[];let last=Date.now();
    for(const n of notes.values()){
      if(n===current)continue;
      const matches=[];
      for(const [word,weight] of features(n).terms)if(source.terms.has(word)){df.set(word,1+(df.get(word)||0));matches.push([word,weight]);}
      if(matches.length)rows.push({n,matches});
      if(Date.now()-last>18){await new Promise(r=>setTimeout(r,0));last=Date.now();}
    }
    const results=rows.map(({n,matches})=>{
      const weighted=matches.map(([word,w])=>[word,Math.min(w,source.terms.get(word))*Math.log(1+notes.size/(1+df.get(word)))]);
      weighted.sort((a,b)=>b[1]-a[1]);const score=weighted.reduce((sum,item)=>sum+item[1],0);
      return {path:n.path,title:n.title,score:Math.min(100,Math.max(1,Math.round(100*score/(score+25)))),reason:"Shared terms: "+weighted.slice(0,3).map(w=>w[0]).join(", ")};
    });
    results.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
    return {results:results.slice(0,Math.max(1,Math.min(25,p.limit||5)))};
  }
  globalThis.BrainRelated=related;
})();

