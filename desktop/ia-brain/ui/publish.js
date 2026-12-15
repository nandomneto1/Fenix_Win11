(() => {
  'use strict';
  const element=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
  const call=(c,p={})=>window.brain.call(c,p);
  const bookStyle='*{box-sizing:border-box}body{max-width:53rem;margin:0 auto;padding:4rem 1.4rem;color:#1b302a;font:1.05rem/1.65 Georgia,serif}header{border-bottom:2px solid #19735d}article{padding:2rem 0;border-bottom:1px solid #b6c7c1}a{color:#0b6b56}h1,h2,h3,nav,summary,small,footer{font-family:system-ui,sans-serif}nav ul{columns:2;padding-left:1.3rem}pre{overflow:auto;background:#eff4f1;padding:1em;white-space:pre-wrap;word-break:break-word}table{border-collapse:collapse}th,td{padding:.4rem;border:1px solid #c1cbc7}blockquote{border-left:3px solid #29826a;padding-left:1rem}footer{font-size:.8rem;color:#58655e}@media print{article{break-before:page}nav{display:none}}';
  async function renderBook(notes,name,progress,active) {
    const output=document.implementation.createHTMLDocument(name);
    output.documentElement.lang='en';
    const charset=element('meta');charset.setAttribute('charset','utf-8');
    const policy=element('meta');policy.httpEquiv='Content-Security-Policy';policy.content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
    output.head.prepend(charset,policy);output.head.append(element('style',bookStyle));
    const head=element('header');head.append(element('h1',name),element('p',notes.length+' '+(notes.length===1?'note':'notes')));
    const nav=element('nav'),index=element('ul');nav.append(element('h2','Contents'),index);output.body.append(head,nav);
    const anchors=new Map(notes.map((n,i)=>[n.path,'note-'+(i+1)]));let total=0;
    for(const [i,n] of notes.entries()) {
      if(!active())throw Error('Export cancelled.');
      progress(i+1,notes.length);
      const note=await call('read',{path:n.path});total+=note.content.length;
      if(total>24*1024*1024)throw Error('This selection is too large. Export one folder at a time.');
      const article=element('article');article.id=anchors.get(n.path);
      window.BrainMarkdown.render(note.content,n.title,article,{});
      const resolved=new Map((note.links||[]).map(l=>[l.target,l.path]));
      for(const a of article.querySelectorAll('a')) {
        const target=a.title||'',key=target.split('#')[0],p=resolved.get(target)||resolved.get(key);
        if(anchors.has(p))a.setAttribute('href','#'+anchors.get(p));
        else if(/^https?:\/\//i.test(target)){a.href=target;a.rel='noreferrer';}
        else a.replaceWith(document.createTextNode(a.textContent));
      }
      for(const h of article.querySelectorAll('[id]'))h.removeAttribute('id');
      for(const b of article.querySelectorAll('button'))b.replaceWith(document.createTextNode(b.textContent));
      for(const box of article.querySelectorAll('input')){if(box.checked)box.setAttribute('checked','');box.disabled=true;}
      const item=element('li'),link=element('a',n.path.replace(/\.md$/i,''));link.setAttribute('href','#'+article.id);item.append(link);index.append(item);
      article.append(element('footer',n.path));output.body.append(article);
    }
    return '<!doctype html>\n'+output.documentElement.outerHTML;
  }
  async function open(current){
    if(document.querySelector('#publish-dialog'))return;
    const list=await call('list');
    if(!list.notes.length)throw Error('Create a note before exporting.');
    const dialog=element('dialog');dialog.id='publish-dialog';
    dialog.setAttribute('aria-label','Export HTML notebook');
    const title=element('h2','Export HTML notebook'),hint=element('p','Save a readable, printable HTML file with links between the selected notes.');
    const label=element('label','Include '),select=element('select');
    const add=(id,text)=>{const o=element('option',text);o.value=id;select.append(o);};
    if(current&&list.notes.some(n=>n.path===current))add('current','Current note');
    add('all','Entire vault');for(const f of list.folders)add('folder/'+f,f+'/');
    label.append(select);
    const status=element('p');status.setAttribute('role','status');
    const actions=element('div');actions.className='dialog-actions';
    const cancel=element('button','Cancel');cancel.className='button outline';
    const save=element('button','Export HTML');save.className='button primary';
    actions.append(cancel,save);dialog.append(title,hint,label,status,actions);document.body.append(dialog);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});cancel.onclick=()=>dialog.close();
    save.onclick=async()=>{
      save.disabled=true;select.disabled=true;
      try{
        const choice=select.value;
        const notes=list.notes.filter(n=>choice==='all'||(choice==='current'?n.path===current:n.path.startsWith(choice.slice(7)+'/')));
        if(!notes.length)throw Error('This folder contains no notes.');
        const name=choice==='current'?notes[0].title:choice==='all'?list.name:choice.slice(7);
        const html=await renderBook(notes,name,(n,all)=>{status.textContent='Preparing note '+n+' of '+all+'…';},()=>dialog.open);
        if(!dialog.open)return;
        if(window.chrome?.webview) {
          const result=await call('saveHtml',{html});
          status.textContent=result.cancelled?'Export cancelled.':'Saved to '+result.path;
        }else{
          const url=URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'}));
          const link=element('a'); link.href=url;link.download=(name.replace(/[\\/:*?"<>|]/g,'-')||'Notebook')+'.html';
          document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),15000);status.textContent='HTML notebook downloaded.';
        }
        cancel.textContent='Close';
      }catch(e){status.textContent=e.message||String(e);}
      finally{save.disabled=false;select.disabled=false;}
    };
    dialog.showModal();
  }
  window.BrainPublish={open,renderBook};
})();

