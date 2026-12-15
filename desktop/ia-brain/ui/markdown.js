/* DOM-only renderer. Note text is never interpreted as HTML or executable code. */
(() => {
  "use strict";
  const make = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  const bare = (s) => s.replace(/[*_`~=#]/g, "").trim();
  let nextGroup = 0;
  let activePeek = null;

  function dropPeek() {
    if (!activePeek) return;
    clearTimeout(activePeek.timer);
    clearTimeout(activePeek.leave);
    activePeek.link.removeAttribute("aria-describedby");
    activePeek.panel?.remove();
    activePeek.observer?.disconnect();
    activePeek = null;
  }
  function attachPeek(link, target, wiki, hooks) {
    let checked = target;
    if (!wiki) {
      try { checked = decodeURIComponent(checked); } catch { return; }
    }
    const filename = checked.split("#")[0];
    if (!hooks.peekNote || /^[a-z][a-z\d+.-]*:|^[/\\]{2}|[\u0000-\u001f]/i.test(checked) ||
        (filename && /\.[\w-]+$/.test(filename) && !/\.(?:md|markdown)$/i.test(filename) && !wiki)) return;
    if (/\.(?:png|jpe?g|gif|svg|webp|bmp|pdf|mp[34]|wav|ogg|webm|canvas|base|html?|exe)$/i.test(filename)) return;
    link.classList.add("note-preview-link");
    let dismissFocus = false;
    const leave = () => {
      if (activePeek?.link !== link) return;
      clearTimeout(activePeek.leave);
      activePeek.leave = setTimeout(() => {
        const p = activePeek;
        if (p?.link === link && !p.panel?.matches(":hover") && !p.panel?.contains(document.activeElement) &&
            document.activeElement !== link && !link.matches(":hover")) dropPeek();
      }, 180);
    };
    const show = (keyboard) => {
      if (dismissFocus) { dismissFocus = false; return; }
      if (activePeek?.link === link) { clearTimeout(activePeek.leave); return; }
      dropPeek();
      const request = activePeek = {link};
      request.timer = setTimeout(async () => {
        let note;
        try { note = await hooks.peekNote(target, wiki); } catch { /* Broken or ambiguous note. */ }
        if (activePeek !== request || !link.isConnected) return;
        if (!note?.content) { dropPeek(); return; }
        const panel = request.panel = make("aside", undefined, "note-page-preview");
        panel.id = "note-peek-" + (++nextGroup);
        panel.tabIndex = -1;
        panel.setAttribute("role","region");
        panel.setAttribute("aria-label","Page preview");
        const article = make("article");
        const text = String(note.content).slice(0,16000);
        render(text, note.title, article, {embedded:true,readOnly:true});
        panel.append(article);
        if (text.length < note.content.length) panel.append(make("p","Preview excerpt","preview-truncated"));
        const rect = link.getBoundingClientRect();
        document.body.append(panel);
        const box = panel.getBoundingClientRect(), inset = 8;
        const x = Math.max(inset, Math.min(rect.left,innerWidth-box.width-inset));
        const y = rect.bottom+box.height+inset <= innerHeight ? rect.bottom+4 :
          Math.max(inset,Math.min(rect.top-box.height-4,innerHeight-box.height-inset));
        panel.style.left=x+"px";panel.style.top=y+"px";
        link.setAttribute("aria-describedby",panel.id);
        panel.onpointerenter=()=>clearTimeout(request.leave);
        panel.onpointerleave=leave;panel.onfocusout=leave;
        request.observer = new MutationObserver(() => {
          if (activePeek===request&&(!link.isConnected || !link.getClientRects().length)) dropPeek();
        });
        request.observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["hidden","class"]});
      }, keyboard?50:280);
    };
    link.addEventListener("pointerenter",e=>{if(e.pointerType!=="touch")show(false);});
    link.addEventListener("pointerleave",leave);
    link.addEventListener("focus",()=>show(true));
    link.addEventListener("blur",leave);
    link.addEventListener("keydown",e=>{
      if (e.key==="ArrowDown" && activePeek?.link===link && activePeek.panel) {
        e.preventDefault(); activePeek.panel.focus({preventScroll:true});
      }
    });
    link.addEventListener("brain-preview-restore",()=>{dismissFocus=true;link.focus({preventScroll:true});});
  }
  document.addEventListener("keydown",e=>{
    const p=activePeek;
    if (!p || e.key!=="Escape") return;
    const returnFocus=p.panel?.contains(document.activeElement);
    dropPeek();
    if (returnFocus) p.link.dispatchEvent(new Event("brain-preview-restore"));
  },true);
  document.addEventListener("pointerdown",e=>{
    const p=activePeek;
    if(p&&!p.link.contains(e.target)&&!p.panel?.contains(e.target))dropPeek();
  },true);
  window.addEventListener("resize",dropPeek);
  document.addEventListener("scroll",e=>{
    const p=activePeek;
    if(p?.panel && !p.panel.contains(e.target))dropPeek();
  },true);
  function formula(source, display) {
    const host = make(display?"div":"span",undefined,display?"note-display-math":"note-inline-math");
    try {
      if (!window.katex || source.length>12000) throw Error();
      window.katex.render(source,host,{displayMode:display,output:"mathml",trust:false,strict:"ignore",throwOnError:true,maxExpand:500,maxSize:12});
    } catch {
      const delim=display?"$$":"$";
      host.append(make("code",delim+source+delim));
    }
    return host;
  }
  function focusAnchor(target) {
    if(target?.isConnected){target.focus({preventScroll:true});target.scrollIntoView({block:"nearest"});}
  }
  function inline(parent, source, hooks, depth = 0) {
    if (depth > 7) {
      parent.append(source);
      return;
    }
    const tokens =
      /\\([\\*`_[\]#!=~$^])|(!?)\[\[([^\]\n]+)\]\]|(!?)\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\s]|\([^()\n]*\))+)(?:\s+"[^"\n]*")?\)|(`+)([^\n]*?)\7|(\*\*|__|~~|==|\*|_)(?=\S)([^\n]*?\S)\9|(^|[\s(])#([\p{L}\p{N}_/-]+)|(?<!\$)\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![\d$])|\[\^([^\]\n]+)\]|\^\[((?:\\.|[^\[\]\\\n]|\[[^\]\n]*\])+)\]/gu;
    let end = 0;
    for (const match of source.matchAll(tokens)) {
      const [
        raw,
        escaped,
        wikiEmbed,
        wiki,
        img,
        text,
        uri,
        ticks,
        code,
        delimiter,
        formatted,
        space,
        tag,
        math,
        footLabel,
        footText,
      ] = match;
      parent.append(source.slice(end, match.index));
      if (escaped) parent.append(escaped);
      else if (wiki !== undefined || uri !== undefined) {
        const parts = wiki?.split("|") || [];
        const target =
          wiki !== undefined ? parts.shift().trim() : uri.replace(/^<|>$/g, "");
        const label =
          wiki !== undefined
            ? parts.join("|").trim() || target
            : text || target;
        const embed = !!(img || wikiEmbed);
        if (hooks.readOnly) { parent.append(make("span",label));end=match.index+raw.length;continue; }
        const link = make("a", label);
        link.href = "#";
        link.title = target;
        link.addEventListener("click", (e) => {
          e.preventDefault();
          hooks.link(target, wiki !== undefined);
        });
        parent.append(link);
        if (!embed) attachPeek(link,target,wiki!==undefined,hooks);
        if (
          embed &&
          hooks.image &&
          /\.(?:png|jpe?g|gif|webp|bmp)(?:[#?].*)?$/i.test(target) &&
          !/^[a-z]+:/i.test(target)
        ) {
          hooks
            .image(target, wiki !== undefined)
            .then((url) => {
              if (
                typeof url !== "string" ||
                !/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i.test(url)
              )
                return;
              const picture = make("img");
              picture.src = url;
              picture.alt = label;
              picture.loading = "lazy";
              link.replaceChildren(picture);
            })
            .catch(() => {});
        } else if (
          wikiEmbed &&
          hooks.embedNote &&
          !/\.(?:png|jpe?g|gif|webp|bmp|pdf|mp[34]|wav|ogg|webm|canvas|base)(#|$)/i.test(
            target,
          )
        ) {
          hooks
            .embedNote(target)
            .then((note) => {
              if (!note || !link.isConnected) return;
              const container = make("span", undefined, "note-embed");
              const excerpt = make("span", undefined, "note-embed-content");
              link.replaceWith(container);
              container.append(link, excerpt);
              render(note.content, note.title, excerpt, {
                link: note.link,
                tag: hooks.tag,
                embedded: true,
              });
            })
            .catch(() => {});
        }
      } else if (ticks) parent.append(make("code", code));
      else if (math!==undefined) parent.append(formula(math,false));
      else if (footLabel!==undefined || footText!==undefined) {
        const ref=hooks.footnote?.(footLabel,footText);
        parent.append(ref||raw);
      }
      else if (delimiter) {
        const el = make(
          {
            "**": "strong",
            __: "strong",
            "*": "em",
            _: "em",
            "~~": "del",
            "==": "mark",
          }[delimiter],
        );
        inline(el, formatted, hooks, depth + 1);
        parent.append(el);
      } else if (tag) {
        parent.append(space);
        const chip = make(hooks.readOnly?"span":"button", "#" + tag, "tag");
        if(!hooks.readOnly)chip.onclick = () => hooks.tag?.(tag);
        parent.append(chip);
      } else parent.append(raw);
      end = match.index + raw.length;
    }
    parent.append(source.slice(end));
  }
  const listPattern = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/;
  const fencePattern = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
  const headingPattern = /^(#{1,6})\s+(.+?)\s*#*$/;
  const hrPattern = /^\s{0,3}(?:(-\s*){3,}|(\*\s*){3,}|(_\s*){3,})$/;
  const splitCells = (line) =>
    line
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/)
      .map((s) => s.trim().replace(/\\\|/g, "|"));
  function render(source, title, parent, hooks) {
    if (activePeek && parent.contains(activePeek.link)) dropPeek();
    const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
    const fragment = document.createDocumentFragment(),
      outline = [];
    let i = 0,
      seenProse = false,
      imageCount = 0,
      embedCount = 0;
    const boundedHooks = {
      ...hooks,
      peekNote: hooks.readOnly ? null : hooks.peekNote || hooks.embedNote,
      embedNote: hooks.embedNote
        ? (target) =>
            ++embedCount <= 6 ? hooks.embedNote(target) : Promise.resolve(null)
        : null,
      image: hooks.image
        ? (...args) =>
            ++imageCount <= 20 ? hooks.image(...args) : Promise.resolve(null)
        : null,
    };
    const group=++nextGroup, definitions=new Map(), skip=new Set(), notes=new Map();
    const mathBlocks=new Map();
    const refKey=s=>String(s).trim().toLocaleLowerCase();
    boundedHooks.footnote=(label,body)=>{
      const key=label!==undefined?"named-"+refKey(label):"inline-"+notes.size;
      const text=body??definitions.get(key);
      if(text==null)return null;
      let entry=notes.get(key);
      if(!entry){
        entry={number:notes.size+1,refs:[],text,item:make("li")};
        entry.item.id="brain-foot-"+group+"-"+entry.number;entry.item.tabIndex=-1;
        notes.set(key,entry);
      }
      const sup=make("sup",undefined,"note-footnote-ref");
      const ref=make("a",String(entry.number));ref.href="#"+entry.item.id;
      ref.id=entry.item.id+"-ref-"+(entry.refs.length+1);
      ref.setAttribute("aria-label","Footnote "+entry.number);
      ref.onclick=e=>{e.preventDefault();focusAnchor(entry.item);};
      entry.refs.push(ref);sup.append(ref);return sup;
    };
    function titleLine(text, level) {
      const h = make("h" + level);
      if (!hooks.embedded) h.id = "heading-" + outline.length;
      inline(h, text, boundedHooks);
      outline.push({ text: h.textContent || bare(text), level, id: h.id });
      fragment.append(h);
    }
    if (lines[0]?.trim() === "---") {
      const stop = lines.findIndex(
        (row, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(row),
      );
      if (stop > 0) {
        const panel = make("details", undefined, "frontmatter");
        panel.append(
          make("summary", globalThis.BrainLinuxHost?.info?.embedded ? "Propriedades" : "Properties"),
          make("pre", lines.slice(1, stop).join("\n")),
        );
        fragment.append(panel);
        i = stop + 1;
      }
    }
    // Locate definitions outside code and display math. Line numbers stay stable for task toggles.
    let fence=null;
    for(let j=i;j<lines.length;j++){
      const line=lines[j], marker=fencePattern.exec(line);
      if(marker){
        if(!fence)fence=marker[1];
        else if(marker[1][0]===fence[0]&&marker[1].length>=fence.length&&!marker[2].trim())fence=null;
        continue;
      }
      if(fence)continue;
      const open=/^\s{0,3}\$\$(.*)$/.exec(line);
      if(open){
        let end=j,value=open[1], matched=/(?<!\\)\$\$\s*$/.test(value);
        if(!matched){
          while(end+1<lines.length){
            const next=lines[++end];
            if(fencePattern.test(next))break;
            if(/(?<!\\)\$\$\s*$/.test(next)){matched=true;break;}
            if(/^\s{0,3}\$\$/.test(next))break;
          }
          if(matched)value=[value,...lines.slice(j+1,end+1)].join("\n");
        }
        if(matched){mathBlocks.set(j,{value:value.replace(/\$\$\s*$/,"").trim(),end});j=end;continue;}
      }
      const def=/^ {0,3}\[\^([^\]\n]+)\]:[ \t]*(.*)$/.exec(line);
      if(!def)continue;
      const content=[def[2]];skip.add(j);
      while(j+1<lines.length){
        const next=lines[j+1],cont=/^(?: {4}|\t)(.*)$/.exec(next);
        if(cont){content.push(cont[1]);skip.add(++j);}
        else if(!next.trim() && /^(?: {4}|\t)/.test(lines[j+2]||"")){content.push("");skip.add(++j);}
        else break;
      }
      const key="named-"+refKey(def[1]);if(!definitions.has(key))definitions.set(key,content.join("\n"));
    }
    while (i < lines.length && (!lines[i].trim()||skip.has(i))) i++;
    if (!/^#\s/.test(lines[i] || "")) titleLine(title, 1);
    const isBlock = (row, idx) =>
      !row?.trim() ||
      skip.has(idx) || mathBlocks.has(idx) ||
      fencePattern.test(row) ||
      headingPattern.test(row) ||
      hrPattern.test(row) ||
      /^\s*>/.test(row) ||
      listPattern.test(row) ||
      (row.includes("|") && /^\s*\|?\s*:?-{3}/.test(lines[idx + 1] || ""));
    while (i < lines.length) {
      const row = lines[i];
      if (!row.trim() || skip.has(i)) {
        i++;
        continue;
      }
      if(mathBlocks.has(i)){
        const block=mathBlocks.get(i);fragment.append(formula(block.value,true));i=block.end+1;continue;
      }
      const fence = row.match(fencePattern),
        heading = row.match(headingPattern);
      if (fence) {
        const content = [];
        i++;
        const ending = new RegExp(
          "^\\s{0,3}" + fence[1][0] + "{" + fence[1].length + ",}\\s*$",
        );
        while (i < lines.length && !ending.test(lines[i]))
          content.push(lines[i++]);
        if (i < lines.length) i++;
        const pre = make("pre");
        pre.append(make("code", content.join("\n")));
        fragment.append(pre);
        continue;
      }
      if (heading) {
        titleLine(heading[2], heading[1].length);
        i++;
        continue;
      }
      if (hrPattern.test(row)) {
        fragment.append(make("hr"));
        i++;
        continue;
      }
      if (/^\s*>/.test(row)) {
        const callout = row.match(/^\s*>\s*\[!([\w-]+)\]([+-]?)\s*(.*)$/i);
        const block = make(callout?.[2] ? "details" : "blockquote");
        if (callout) {
          block.className = "callout";
          block.dataset.type = callout[1].toLowerCase();
          if (callout[2] === "+") block.open = true;
          const header = make(callout[2] ? "summary" : "strong");
          inline(
            header,
            callout[3] ||
              callout[1].charAt(0).toUpperCase() + callout[1].slice(1),
            boundedHooks,
          );
          block.append(header);
          i++;
        }
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          const p = make("p");
          inline(p, lines[i++].replace(/^\s*>\s?/, ""), boundedHooks);
          block.append(p);
        }
        fragment.append(block);
        continue;
      }
      if (row.includes("|") && /^\s*\|?\s*:?-{3}/.test(lines[i + 1] || "")) {
        const wrap = make("div", undefined, "table-wrap"),
          table = make("table"),
          head = make("thead"),
          theadrow = make("tr");
        for (const cell of splitCells(row)) {
          const th = make("th");
          inline(th, cell, boundedHooks);
          theadrow.append(th);
        }
        head.append(theadrow);
        table.append(head);
        i += 2;
        const body = make("tbody");
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          const tr = make("tr");
          for (const cell of splitCells(lines[i++])) {
            const td = make("td");
            inline(td, cell, boundedHooks);
            tr.append(td);
          }
          body.append(tr);
        }
        table.append(body);
        wrap.append(table);
        fragment.append(wrap);
        continue;
      }
      if (listPattern.test(row)) {
        const stack = [];
        while (i < lines.length) {
          const m = lines[i].match(listPattern);
          if (!m) break;
          const indent = m[1].replace(/\t/g, "    ").length,
            type = /\d/.test(m[2]) ? "ol" : "ul";
          while (stack.length && indent < stack.at(-1).indent) stack.pop();
          if (
            stack.length &&
            indent === stack.at(-1).indent &&
            type !== stack.at(-1).type
          )
            stack.pop();
          if (!stack.length || indent > stack.at(-1).indent) {
            const el = make(type);
            if (type === "ol") el.start = parseInt(m[2], 10);
            (stack.at(-1)?.last || fragment).append(el);
            stack.push({ indent, type, el, last: null });
          }
          const layer = stack.at(-1),
            li = make("li"),
            task = m[3].match(/^\[([ xX])\]\s*(.*)$/);
          if (task) {
            const index = i,
              toggle = make("input");
            toggle.type = "checkbox";
            toggle.checked = task[1] !== " ";
            toggle.setAttribute("aria-label", bare(task[2]) || "Task");
            if (hooks.task)
              toggle.onchange = () => hooks.task(index, toggle.checked);
            else {
              toggle.disabled = true;
              toggle.dataset.embedded = "true";
            }
            li.className = "task";
            li.append(toggle);
            inline(li, task[2], boundedHooks);
          } else inline(li, m[3], boundedHooks);
          layer.el.append(li);
          layer.last = li;
          i++;
        }
        continue;
      }
      const paragraph = make("p");
      const parts = [row];
      i++;
      while (i < lines.length && !isBlock(lines[i], i)) parts.push(lines[i++]);
      parts.forEach((part, n) => {
        if (n) paragraph.append(/ {2}$/.test(parts[n - 1]) ? make("br") : " ");
        inline(paragraph, part.trim(), boundedHooks);
      });
      if (!seenProse) {
        paragraph.className = "lede";
        seenProse = true;
      }
      fragment.append(paragraph);
    }
    if(notes.size){
      const section=make("section",undefined,"note-footnotes"),list=make("ol");
      section.setAttribute("aria-label","Footnotes");section.append(make("hr"),list);
      for(const entry of notes.values()){
        for(const para of entry.text.split(/\n\s*\n/)){
          const p=make("p");inline(p,para.replace(/\n/g," "),{...boundedHooks,footnote:null});entry.item.append(p);
        }
        const backs=make("span",undefined,"note-footnote-backlinks");
        entry.refs.forEach((ref,n)=>{
          const back=make("a",entry.refs.length===1?"↩":"↩"+(n+1));
          back.href="#"+ref.id;back.setAttribute("aria-label","Back to reference "+(n+1)+" for footnote "+entry.number);
          back.onclick=e=>{e.preventDefault();focusAnchor(ref);};backs.append(back);
        });
        entry.item.append(backs);list.append(entry.item);
      }
      fragment.append(section);
    }
    parent.replaceChildren(fragment);
    return outline;
  }
  window.BrainMarkdown = { render };
})();
