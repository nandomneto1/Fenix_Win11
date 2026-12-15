(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const embedded = !!window.BrainLinuxHost?.info?.embedded;
  if (embedded) document.documentElement.classList.add("fenix");

  const make = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  const symbol = (name) => {
    const e = make("span");
    e.dataset.icon = name;
    e.setAttribute("aria-hidden", "true");
    return e;
  };
  const button = (label, fn, cls = "button outline") => {
    const e = make("button", label, cls);
    e.onclick = () => action(fn);
    return e;
  };
  const api = (name, payload = {}) => window.brain.call(name, payload);
  const storage = {
    get: (k, def) => {
      try {
        return JSON.parse(localStorage.getItem(k)) ?? def;
      } catch {
        return def;
      }
    },
    set: (k, v) => {
      try {
        const encoded = JSON.stringify(v);
        localStorage.setItem(k, encoded);
        return localStorage.getItem(k) === encoded;
      } catch { return false; }
    },
    del: (k) => {
      try {
        localStorage.removeItem(k);
      } catch {}
    },
  };
  const state = {
    root: "",
    name: "",
    notes: [],
    folders: [],
    files: [],
    note: null,
    view: "notes",
    mode: "read",
    draft: "",
    dirty: false,
    outline: [],
    expanded: new Set(),
    limits: new Map(),
    history: [],
    pos: -1,
    bookmarks: [],
    tabs: [],
    graph: {
      source: "notes",
      sources: [],
      view: null,
      selected: null,
      anchor: null,
      detail: null,
      version: 0,
    },
  };
  const basename = (p) =>
    String(p || "")
      .split("/")
      .pop();
  const dir = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const stem = (p) => basename(p).replace(/\.md$/i, "");
  const localKey = (kind, p = "") =>
    "ia-brain/" + state.root + "/" + kind + "/" + p;
  const fmt = (n) => Number(n || 0).toLocaleString("en-US");
  const count = (n, one, many = one + "s") => fmt(n) + " " + (n === 1 ? one : many);
  const notePath = (p) => state.notes.some((n) => n.path === p);
  const msg = (e) => String(e?.message || e);
  let ongoing = Promise.resolve(),
    autoTimer,
    toastTimer,
    dialogFinish,
    previewTimer,
    graphTimer,
    tree,
    liveImageCache = new Map();
  const relatedCache = new Map();
  const readOnly = (v) => {
    $("#editor").readOnly = v;
    for (const checkbox of document.querySelectorAll(
      "#preview input[type=checkbox]:not([data-embedded])",
    ))
      checkbox.disabled = v;
  };
  function status(message, kind = "idle") {
    $("#status").textContent = message;
    $("#statusbar").dataset.state = kind;
  }
  function toast(message) {
    const box = $("#toast");
    box.textContent = message;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (box.hidden = true), 2800);
  }
  // Extension pickers manage their own windows and can stay open until a user acts.
  function launchExtension(open) {
    Promise.resolve()
      .then(open)
      .catch((error) => toast(msg(error)));
  }
  function action(fn, lockEditor = true) {
    const job = ongoing.then(async () => {
      if (lockEditor) readOnly(true);
      try {
        return await fn();
      } finally {
        if (lockEditor) readOnly(false);
      }
    });
    ongoing = job.catch((e) => {
      toast(msg(e));
      status(msg(e), "error");
    });
    return ongoing;
  }
  const dialog = $("#dialog"),
    dialogContent = $("#dialog-content");
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    dialogFinish?.(null);
  });
  function modal(title, draw) {
    dialogFinish?.(null);
    return new Promise((resolve) => {
      const done = (value) => {
        dialogFinish = undefined;
        if (dialog.open) dialog.close();
        resolve(value);
      };
      dialogFinish = done;
      dialogContent.replaceChildren();
      const heading = make("div", undefined, "modal-heading"),
        close = make("button", undefined, "icon-button");
      close.dataset.icon = "close";
      close.title = "Close";
      close.setAttribute("aria-label", "Close");
      close.onclick = () => done(null);
      const caption = make("h2", title);
      caption.id = "dialog-title";
      heading.append(caption, close);
      dialogContent.append(heading);
      const focus = draw(dialogContent, done);
      dialog.showModal();
      requestAnimationFrame(() => {
        focus?.focus();
        if (focus?.tagName === "INPUT" && focus.type === "text") focus.select();
      });
    });
  }
  function choose(title, description, options) {
    return modal(title, (box, done) => {
      box.append(make("p", description, "dialog-copy"));
      const actions = make("div", undefined, "dialog-actions");
      for (const opt of options) {
        const b = make(
          "button",
          opt.label,
          "button " + (opt.style || "outline"),
        );
        b.onclick = () => done(opt.value);
        actions.append(b);
      }
      box.append(actions);
      const preferred = options.findIndex((option) => option.initialFocus);
      return actions.children[preferred] || actions.firstChild;
    });
  }
  function promptText(title, label, value = "", affirm = "Create") {
    return modal(title, (box, done) => {
      const form = make("form"),
        field = make("label", label, "field-label"),
        input = make("input");
      input.type = "text";
      input.value = value;
      input.required = true;
      input.autocomplete = "off";
      field.append(input);
      const actions = make("div", undefined, "dialog-actions"),
        cancel = make("button", "Cancel", "button outline"),
        ok = make("button", affirm, "button primary");
      cancel.type = "button";
      cancel.onclick = () => done(null);
      ok.type = "submit";
      actions.append(cancel, ok);
      form.append(field, actions);
      form.onsubmit = (e) => {
        e.preventDefault();
        if (input.value.trim()) done(input.value.trim());
      };
      box.append(form);
      return input;
    });
  }
  function picker(title, placeholder, load, initial = "") {
    return modal(title, (box, done) => {
      const input = make("input");
      input.type = "search";
      input.placeholder = placeholder;
      input.setAttribute("aria-label", placeholder);
      input.value = initial;
      const rows = make("div", undefined, "choice-list");
      box.append(input, rows);
      let generation = 0,
        idx = 0,
        items = [],
        timer;
      function mark() {
        [...rows.children].forEach((r, i) =>
          r.classList.toggle("current", i === idx),
        );
      }
      async function update() {
        const seq = ++generation;
        try {
          const result = await load(input.value);
          if (seq !== generation || dialogFinish !== done) return;
          items = result;
          idx = 0;
          rows.replaceChildren();
          if (!items.length) {
            rows.append(make("p", "No matches.", "dialog-copy"));
            return;
          }
          for (const item of items) {
            const r = make("button", undefined, "choice"),
              desc = make("span");
            desc.append(make("strong", item.label));
            if (item.detail) desc.append(make("small", item.detail));
            r.append(desc);
            if (item.key) r.append(make("span", item.key, "shortcut"));
            r.onclick = () => done(item);
            rows.append(r);
          }
          mark();
        } catch (e) {
          if (seq === generation)
            rows.replaceChildren(make("p", msg(e), "dialog-copy"));
        }
      }
      input.oninput = () => {
        generation++;
        clearTimeout(timer);
        timer = setTimeout(update, 110);
      };
      input.onkeydown = (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          idx = Math.max(
            0,
            Math.min(items.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)),
          );
          mark();
          rows.children[idx]?.scrollIntoView({ block: "nearest" });
        }
        if (e.key === "Enter" && items[idx]) {
          e.preventDefault();
          done(items[idx]);
        }
      };
      update();
      return input;
    });
  }
  const commands = [
    ["new", "New note", "Ctrl N"],
    ["daily", "Open today's daily note", ""],
    ["open", "Open vault folder", "Ctrl O"],
    ["demo", "Open Welcome vault", ""],
    ["search", "Search notes", "Ctrl K"],
    ["graph", "Open knowledge graph", ""],
    ["build-code", "Build code graph", ""],
    ["build-concepts", "Build concept graph", ""],
    ["graph-query", "Query graph evidence", ""],
    ["engine", "Graphify workbench", ""],
    ["atlas", "Knowledge Atlas explorer", ""],
    ...(window.brain?.nativeAtlas ? [["native-atlas", "Open native Knowledge Atlas", ""]] : []),
    ["retrieval", "Vault retrieval and related passages", ""],
    ["sync", "Folder sync", ""],
    ["profile", "Vault settings and compatibility", ""],
    ["properties", "Edit note properties", ""],
    ["compose", "Split or merge a note", ""],
    ["publish", "Export notes as HTML", ""],
    ["appearance", "Change appearance", ""],
    ["find", "Find in current note", "Ctrl F"],
    ["canvas", "Open canvas", ""],
    ["collections", "Open collections", ""],
    ["folder", "New folder", ""],
    ["edit", "Edit note", "Ctrl E"],
    ["split", "Edit with live preview", ""],
    ["read", "Read note", ""],
    ["save", "Save note", "Ctrl S"],
    ["rename", "Rename or move note", ""],
    ["trash", "Move note to trash", ""],
    ["attach", "Attach file", ""],
    ["template", "Insert template", ""],
    ["versions", "Note version history", ""],
    ["trash-list", "Restore a trashed note", ""],
    ["bookmark", "Toggle bookmark", ""],
    ["bookmarks", "Open a bookmark", ""],
    ["refresh", "Refresh vault from disk", "F5"],
    ["reveal", "Show vault in Explorer", ""],
  ].filter(([id]) => id !== "appearance" || !embedded);
  function mode(name) {
    state.mode = name;
    $("#note-page").classList.toggle("split-mode", name === "split");
    $("#editing-space").hidden = name === "read";
    $("#reading-space").hidden = name === "edit";
    document
      .querySelectorAll(".note-switch button")
      .forEach((b) => {
        const active = b.dataset.action === name;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
    if (name !== "edit" && state.note) preview();
    if (name !== "read") requestAnimationFrame(() => $("#editor").focus());
  }
  function show(view) {
    state.view = view;
    const hasNote = !!state.note;
    // Preview embeds, templates and related notes can all read other files.
    // Only the active document owns the Atlas focus and citation selection.
    window.BrainLinuxHost?.noted?.(state.note?.path || null);
    $("#note-page").hidden = view !== "notes" || !hasNote;
    $("#empty-page").hidden = view !== "notes" || hasNote;
    $("#graph-page").hidden = view !== "graph";
    document
      .querySelectorAll("nav .nav-row")
      .forEach((b) => {
        const current = b.dataset.action === view;
        b.classList.toggle("active", current);
        if (current) b.setAttribute("aria-current", "page");
        else b.removeAttribute("aria-current");
      });
    const area = view === "graph" ? "Knowledge graph" : "Notes";
    $("#area-name").textContent = area;
    $("#area-picker").value = view;
    const path = view === "notes" && hasNote ? state.note.path : "";
    $("#breadcrumb").textContent = path ? path.split("/").join("  /  ") : state.name;
    $("#breadcrumb").title = path || state.name;
    $("#detail-title").textContent = view === "graph" ? "Graph details" : "Note details";
    document.title = (view === "notes" && state.note?.title || area) + " · AI Brain";
    renderTabs();
    if (view === "notes") details();
    else graphDetails();
  }
  function drawMetrics() {
    const matches = state.draft.trim().match(/\S+/g);
    $("#metrics").textContent =
      state.view === "notes" && state.note
        ? count(matches?.length || 0, "word") + "  ·  Markdown"
        : "";
  }
  let draftTimer = null, openingCheckpoint = true;
  const diskDrafts = () => !!window.BrainLinuxHost && !!state.root && !state.root.startsWith("browser-demo:");
  async function clearDraft(path) {
    clearTimeout(draftTimer);
    draftTimer = null;
    storage.del(localKey("draft", path));
    if (diskDrafts()) {
      try { await api("draft.clear", { root: state.root, path }); }
      catch (e) { toast(msg(e)); }
    }
  }
  async function stash() {
    clearTimeout(draftTimer);
    draftTimer = null;
    if (!state.note) return false;
    const {path, revision} = state.note, content = state.draft, root = state.root;
    if (!state.dirty) { await clearDraft(path); return false; }
    let saved;
    if (diskDrafts()) {
      try { saved = await api("draft.write", { root, path, content, revision }); }
      catch { saved = false; }
    } else saved = storage.set(localKey("draft", path), {content, revision});
    if (state.root !== root || state.note?.path !== path || state.draft !== content || !state.dirty) return false;
    if (!saved) status("Draft unavailable. Copy your text before closing.", "error");
    return !!saved;
  }
  function change(text) {
    if (!state.note) return;
    if (
      state.note.content.includes("\r\n") &&
      !/(?<!\r)\n/.test(state.note.content)
    )
      text = text.replace(/\r?\n/g, "\r\n");
    state.draft = text;
    state.dirty = text !== state.note.content;
    $("#editor").value = text;
    status(state.dirty ? "Unsaved changes" : "Saved locally", state.dirty ? "idle" : "ok");
    // Throttle disk writes even during continuous typing. A trailing debounce
    // alone can leave a whole paragraph in memory until typing stops.
    if (draftTimer === null) draftTimer = setTimeout(stash, 350);
    drawMetrics();
    clearTimeout(autoTimer);
    if (state.dirty)
      autoTimer = setTimeout(() => action(() => save(false), false), 950);
    if (state.mode === "split") {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        if (state.mode === "split") preview();
      }, 150);
    }
  }
  $("#editor").addEventListener("input", () => change($("#editor").value));
  function localPath(target, wiki, fromPath = state.note?.path || "") {
    let t = String(target);
    if (!wiki) {
      try {
        t = decodeURIComponent(t);
      } catch {}
    }
    t = t.split("#")[0].replace(/\\/g, "/");
    if (!t || /^[a-z]+:|^\/\//i.test(t)) return null;
    const parts = (dir(fromPath) + "/" + t).split("/"),
      steps = [];
    for (const p of parts) {
      if (!p || p === ".") continue;
      if (p === "..") {
        if (!steps.length) return null;
        steps.pop();
      } else steps.push(p);
    }
    const all = state.files.map((x) => x.path),
      pref = wiki ? [t, steps.join("/")] : [steps.join("/"), t];
    for (const candidate of pref) if (all.includes(candidate)) return candidate;
    const lower = t.toLowerCase();
    const results = all.filter(
      (p) => p.toLowerCase() === lower || p.toLowerCase().endsWith("/" + lower),
    );
    return results.length === 1 ? results[0] : null;
  }
  async function openFile(path) {
    if (notePath(path)) return navigate(path);
    if (/\.canvas$/i.test(path) && window.BrainCanvas?.open) {
      if (await guard()) launchExtension(() => window.BrainCanvas.open(path));
      return;
    }
    if (/\.base$/i.test(path) && window.BrainCollections?.open) {
      if (await guard()) {
        const collections = window.BrainCollections;
        launchExtension(() =>
          collections.openBase
            ? collections.openBase(path)
            : collections.open(path),
        );
      }
      return;
    }
    if (window.BrainSource?.supports(path)) {
      if (await guard()) launchExtension(() => window.BrainSource.open(path));
      return;
    }
    return api("openAttachment", { path });
  }
  async function link(target, wiki = true, fromPath = state.note?.path || "") {
    if (/^https?:\/\//i.test(target)) {
      await api("openExternal", { url: target });
      return;
    }
    if (target.startsWith("#")) {
      if (state.note?.path !== fromPath && !(await navigate(fromPath))) return;
      jump(target.slice(1));
      return;
    }
    const [file, anchor] = target.split("#"),
      attachment = localPath(file, wiki, fromPath);
    if (attachment && !/\.md$/i.test(attachment)) {
      await openFile(attachment);
      return;
    }
    const result = await api("resolve", {
      path: fromPath,
      target: wiki ? target : file,
      markdown: !wiki,
    });
    if (result.path) {
      await navigate(result.path);
      if (anchor) jump(anchor);
      return;
    }
    if (!wiki) {
      toast("This file could not be found in the vault.");
      return;
    }
    const choice = await choose("Create linked note?", file, [
      { label: "Cancel", value: false },
      { label: "Create note", value: true, style: "primary" },
    ]);
    if (choice) await createNote(file);
  }
  function jump(title) {
    const compare = (s) => s.trim().toLocaleLowerCase();
    const h = state.outline.find((x) => compare(x.text) === compare(title));
    if (h) {
      mode("read");
      document.getElementById(h.id)?.scrollIntoView({ block: "start" });
    } else toast("Heading not found in this note.");
  }
  function subsection(content, anchor) {
    if (!anchor) return content;
    const rows = content.split(/\r?\n/);
    const key = anchor.trim().toLocaleLowerCase();
    if (anchor.startsWith("^")) {
      const row = rows.find((line) =>
        line
          .trimEnd()
          .toLocaleLowerCase()
          .endsWith(" " + key),
      );
      return row
        ? row.slice(0, row.toLocaleLowerCase().lastIndexOf(key)).trimEnd()
        : "";
    }
    let begin = -1,
      depth = 0,
      fence = null;
    for (let i = 0; i < rows.length; i++) {
      const marker = rows[i].match(/^\s{0,3}(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length)
          fence = null;
        continue;
      }
      if (fence) continue;
      const heading = rows[i].match(/^(#{1,6})\s+(.+?)\s*#*$/);
      if (!heading) continue;
      if (begin >= 0 && heading[1].length <= depth)
        return rows.slice(begin, i).join("\n");
      if (begin < 0 && heading[2].trim().toLocaleLowerCase() === key) {
        begin = i;
        depth = heading[1].length;
      }
    }
    return begin >= 0 ? rows.slice(begin).join("\n") : "";
  }
  function preview() {
    if (!state.note) return;
    const hostPath = state.note.path,
      root = state.root;
    state.outline = window.BrainMarkdown.render(
      state.draft,
      state.note.title,
      $("#preview"),
      {
        link: (target, wiki) => action(() => link(target, wiki)),
        embedNote: async (target, wiki = true) => {
          const [file, anchor] = target.split("#");
          const resolved = file
            ? await api("resolve", { path: hostPath, target: file, markdown: !wiki })
            : { path: hostPath };
          if (
            !resolved.path ||
            root !== state.root ||
            (!anchor && resolved.path === hostPath)
          )
            return null;
          const n = await api("read", { path: resolved.path });
          const content = subsection(n.content, anchor);
          if (!content || root !== state.root) return null;
          return {
            title: anchor || n.title,
            content,
            link: (target, wiki) => action(() => link(target, wiki, n.path)),
          };
        },
        tag: (v) => action(() => search("#" + v)),
        image: async (target, wiki) => {
          const p = localPath(target, wiki);
          if (!p) return null;
          if (!liveImageCache.has(p)) {
            if (liveImageCache.size >= 20)
              liveImageCache.delete(liveImageCache.keys().next().value);
            liveImageCache.set(
              p,
              api("readImage", { path: p })
                .then((r) => r.dataUrl)
                .catch(() => null),
            );
          }
          return liveImageCache.get(p);
        },
        task: (line, checked) => {
          const rows = state.draft.split(/\r?\n/);
          if (!rows[line]) return;
          rows[line] = rows[line].replace(
            /^(\s*(?:[-+*]|\d+[.)])\s+)\[[ xX]\]/,
            "$1[" + (checked ? "x" : " ") + "]",
          );
          change(rows.join(state.draft.includes("\r\n") ? "\r\n" : "\n"));
          preview();
        },
      },
    );
    details();
  }
  function applyNote(data) {
    openingCheckpoint = true;
    state.note = data;
    state.draft = data.content;
    state.dirty = false;
    $("#editor").value = data.content;
    status("Saved locally", "ok");
    drawMetrics();
  }
  async function save(interactive = true) {
    clearTimeout(autoTimer);
    if (!state.note || !state.dirty) return true;
    const p = state.note.path,
      snapshot = state.draft;
    try {
      const data = await api("save", {
        path: p,
        content: snapshot,
        revision: state.note.revision,
        checkpoint: interactive || openingCheckpoint,
      });
      openingCheckpoint = false;
      state.note = data;
      state.dirty = state.draft !== snapshot;
      status(state.dirty ? "Unsaved changes" : "Saved locally", state.dirty ? "idle" : "ok");
      await stash();
      indexNote(data);
      if (state.mode === "read") preview();
      else details();
      return true;
    } catch (e) {
      const saved = await stash();
      status(saved ? (diskDrafts() ? "Save failed. Draft stored in the vault." :
        "Save failed. Draft in this browser only.") : "Save failed. Copy your text before closing.", "error");
      if (!interactive) {
        toast(msg(e));
        return false;
      }
      const pick = await choose(
        "Your edits are still here",
        msg(e) + "\nSave a separate copy or reload the version on disk.",
        [
          { label: "Keep editing", value: null },
          { label: "Reload from disk", value: "reload" },
          { label: "Save a copy", value: "copy", style: "primary" },
        ],
      );
      if (pick === "copy") {
        const dest = await promptText(
          "Save a copy",
          "New note path",
          p.replace(/\.md$/i, "") + " (recovered).md",
          "Save copy",
        );
        if (!dest) return false;
        const created = await api("create", {
          path: withExt(dest),
          content: state.draft,
        });
        await clearDraft(p);
        indexNote(created);
        await selectData(created, true, false);
        return true;
      }
      if (pick === "reload") {
        const latest = await api("read", { path: p });
        await clearDraft(p);
        applyNote(latest);
        preview();
        return true;
      }
      return false;
    }
  }
  async function guard() {
    if(window.BrainNoteTools?.isOpen() && !(await window.BrainNoteTools.beforeClose()))return false;
    if (
      window.BrainCanvas?.beforeClose &&
      !(await window.BrainCanvas.beforeClose())
    )
      return false;
    return save(true);
  }
  async function selectData(data, history = true, recover = true) {
    const previous = state.note?.path;
    applyNote(data);
    if (history && state.history[state.pos] !== data.path) {
      state.history.splice(state.pos + 1);
      state.history.push(data.path);
      state.pos = state.history.length - 1;
    }
    if (!state.tabs.includes(data.path)) state.tabs.push(data.path);
    if (state.tabs.length > 16) state.tabs.shift();
    storage.set(localKey("tabs"), state.tabs);
    storage.set(localKey("last"), data.path);
    updateArrows();
    const folder = dir(data.path);
    if (folder) {
      const levels = folder.split("/");
      levels.forEach((_, j) =>
        state.expanded.add(levels.slice(0, j + 1).join("/")),
      );
    }
    if (recover) {
      let old = storage.get(localKey("draft", data.path), null);
      if (diskDrafts()) {
        try { old = await api("draft.read", {root: state.root, path: data.path}) || old; }
        catch (e) { toast(msg(e)); }
      }
      if (
        old &&
        typeof old.content === "string" &&
        old.content !== data.content
      ) {
        const answer = await choose("Recover unsaved changes?", data.path, [
          { label: "Use disk version", value: "disk" },
          { label: "Recover draft", value: "recover", style: "primary", initialFocus: true },
        ]);
        if (answer !== "disk") {
          state.draft = old.content;
          state.dirty = true;
          $("#editor").value = state.draft;
          state.mode = "edit";
          if (old.revision !== data.revision)
            state.note.revision = old.revision;
          status("Recovered draft");
        } else await clearDraft(data.path);
      }
    }
    show("notes");
    renderTree();
    mode(state.mode);
    if (state.mode === "edit") preview();
    if (previous !== data.path) $("#reading-space").scrollTop = 0;
    drawMetrics();
  }
  async function navigate(path, history = true) {
    if (!(await guard())) return false;
    const data = await api("read", { path });
    await selectData(data, history);
    return true;
  }
  function updateArrows() {
    document.querySelector('[data-action="back"]').disabled = state.pos <= 0;
    document.querySelector('[data-action="forward"]').disabled =
      state.pos >= state.history.length - 1;
  }
  async function backForward(direction) {
    const i = state.pos + direction;
    if (i < 0 || i >= state.history.length) return;
    if (await navigate(state.history[i], false)) {
      state.pos = i;
      updateArrows();
    }
  }
  function withExt(path) {
    return /\.md$/i.test(path) ? path : path + ".md";
  }
  function indexNote(data) {
    relatedCache.clear();
    const item = { path: data.path, title: data.title, tags: data.tags || [] };
    const i = state.notes.findIndex((n) => n.path === data.path);
    if (i === -1) state.notes.push(item);
    else state.notes[i] = item;
  }
  async function createNote(suggested, content) {
    if (!(await guard())) return;
    const p =
      suggested ||
      (await promptText("New note", "Note name or folder/note.md",
        state.profile?.newLocation === "folder" && state.profile.newFolder ? state.profile.newFolder + "/" :
        state.profile?.newLocation === "current" && state.note && dir(state.note.path) ? dir(state.note.path) + "/" : ""));
    if (!p) return;
    if(/[\\/]$/.test(p))throw Error("Enter a note name after the folder name.");
    const path = withExt(p);
    if(content==null && state.profile?.curated && state.profile.templates){
      const base=state.profile.templates+"/New note.md";
      if(notePath(base))content=window.BrainProfile.renderTemplate((await api("read",{path:base})).content,path,state.profile);
    }
    const data = await api("create", {
      path,
      content: content ?? "# " + stem(path) + "\n\n",
    });
    state.mode = "edit";
    await list();
    await selectData(data);
    requestAnimationFrame(() => {
      const t = $("#editor");
      t.setSelectionRange(t.value.length, t.value.length);
    });
  }
  async function daily() {
    if(state.profile?.hasDailyConfig && window.BrainProfile){
      const s=state.profile,t=new Date(),name=window.BrainProfile.dateFormat(t,s.dailyFormat||"YYYY-MM-DD");
      const path=(s.dailyFolder?s.dailyFolder+"/":"")+name+".md";
      if(notePath(path))return navigate(path);
      const template=s.dailyTemplate?withExt(s.dailyTemplate):"";
      const content=template&&notePath(template)?window.BrainProfile.renderTemplate((await api("read",{path:template})).content,path,s,t):"# "+stem(path)+"\n\n";
      return createNote(path,content);
    }
    const t = new Date(),
      p =
        "Daily/" +
        t.getFullYear() +
        "-" +
        String(t.getMonth() + 1).padStart(2, "0") +
        "-" +
        String(t.getDate()).padStart(2, "0") +
        ".md";
    if (notePath(p)) await navigate(p);
    else await createNote(p, "# " + stem(p) + "\n\n");
  }
  function remember() {
    storage.set(localKey("expanded"), [...state.expanded]);
  }
  async function list(force = false) {
    const d = await api(force ? "refresh" : "list");
    state.notes = d.notes || [];
    state.folders = d.folders || [];
    state.files = d.files || [];
    tree = null;
    relatedCache.clear();
    renderTree();
    return d;
  }
  function loadPrefs() {
    state.expanded = new Set(storage.get(localKey("expanded"), []));
    state.bookmarks = storage.get(localKey("bookmarks"), []);
    state.tabs = storage.get(localKey("tabs"), []);
    state.history = [];
    state.pos = -1;
    state.note = null;
    state.dirty = false;
    state.draft = "";
    state.mode = "read";
    state.graph = {
      source: "notes",
      sources: [],
      view: null,
      selected: null,
      anchor: null,
      detail: null,
      version: (state.graph.version || 0) + 1,
    };
    liveImageCache.clear();
    tree = null;
    state.limits.clear();
  }
  async function enterVault(vault) {
    state.root = vault.root || "";
    state.profile=vault.profile||{};
    state.name =
      vault.name || basename(state.root.replace(/\\/g, "/")) || "Local vault";
    $("#vault-name").textContent = state.name;
    $("#vault-switch").title = state.root || "Open a vault";
    loadPrefs();
    if (!state.root) {
      state.files = [];
      state.folders = [];
      state.notes = [];
      show("notes");
      renderTree();
      status("Choose a vault folder");
      return;
    }
    const listing = await list();
    if(state.profile.hasSettings&&!storage.get(localKey("profileImported"),false)){
      state.tabs=[...new Set([...state.tabs,...state.profile.tabs||[]])].filter(notePath).slice(0,16);
      state.bookmarks=[...new Set([...state.bookmarks,...state.profile.bookmarks||[]])].filter(notePath);
      storage.set(localKey("tabs"),state.tabs);storage.set(localKey("bookmarks"),state.bookmarks);
      if(!storage.get(localKey("last"),"")&&notePath(state.profile.activeFile))storage.set(localKey("last"),state.profile.activeFile);
      storage.set(localKey("profileImported"),true);
    }
    state.tabs = state.tabs.filter(notePath);
    state.bookmarks = state.bookmarks.filter(notePath);
    const last = storage.get(localKey("last"), ""),
      welcome = state.notes.find((n) => n.path.toLowerCase() === "welcome.md");
    const next = notePath(last) ? last : welcome?.path || state.notes[0]?.path;
    if (next) await selectData(await api("read", { path: next }));
    else {
      show("notes");
      status("Vault ready", "ok");
    }
    if (!state.dirty) status("Vault ready" + (listing.skipped ? " · " + count(listing.skipped, "entry", "entries") + " skipped" : ""), "ok");
  }
  async function switchVault(demo = false) {
    if (!(await guard())) return;
    const old = state.root,
      v = await api(demo ? "openDemo" : "openVault");
    if (v.cancelled) return;
    if (v.root !== old || demo) await enterVault(v);
  }
  function makeTree() {
    const root = { dirs: new Map(), files: [] };
    const branch = (path) => {
      let d = root;
      for (const name of path.split("/").filter(Boolean)) {
        if (!d.dirs.has(name)) d.dirs.set(name, { dirs: new Map(), files: [] });
        d = d.dirs.get(name);
      }
      return d;
    };
    state.folders.forEach(branch);
    state.notes.forEach((n) =>
      branch(dir(n.path)).files.push({ path: n.path, note: true }),
    );
    const notes = new Set(state.notes.map((n) => n.path));
    state.files.forEach((f) => {
      if (!notes.has(f.path))
        branch(dir(f.path)).files.push({ path: f.path, note: false });
    });
    return root;
  }
  function renderTree() {
    const target = $("#files");
    if (!target) return;
    $("#note-count").textContent = fmt(state.notes.length);
    const focused = target.contains(document.activeElement) ? document.activeElement.title : null;
    tree ||= makeTree();
    const frag = document.createDocumentFragment();
    function draw(folder, prefix, level) {
      const entries = [
        ...[...folder.dirs]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([name, data]) => ({ name, data })),
        ...folder.files.slice().sort((a, b) => a.path.localeCompare(b.path)),
      ];
      const limit = state.limits.get(prefix) || 120;
      for (const entry of entries.slice(0, limit)) {
        const p = entry.path || (prefix ? prefix + "/" : "") + entry.name,
          isDir = !!entry.data,
          open = state.expanded.has(p),
          row = make("button", undefined, "tree-row");
        row.title = p;
        if (p === state.note?.path) row.setAttribute("aria-current", "page");
        row.style.setProperty("--level", Math.min(level, 7));
        row.classList.toggle("selected", p === state.note?.path);
        row.append(
          make("span", isDir ? (open ? "⌄" : "›") : "", "tree-arrow"),
          symbol(isDir ? "folder" : entry.note ? "file" : "attach"),
          make("span", isDir ? entry.name : entry.note ? stem(p) : basename(p)),
        );
        if (isDir) {
          row.setAttribute("aria-expanded", String(open));
          row.onclick = () => {
            open ? state.expanded.delete(p) : state.expanded.add(p);
            remember();
            renderTree();
          };
        } else row.onclick = () => action(() => openFile(p));
        frag.append(row);
        if (isDir && open) draw(entry.data, p, level + 1);
      }
      if (limit < entries.length) {
        const b = button(
          "Show " + Math.min(120, entries.length - limit) + " more…",
          () => {
            state.limits.set(prefix, limit + 120);
            renderTree();
          },
          "tree-row",
        );
        b.style.setProperty("--level", level + 1);
        frag.append(b);
      }
    }
    draw(tree, "", 0);
    if (!frag.childNodes.length)
      frag.append(make("p", "This vault has no files.", "tree-placeholder"));
    target.replaceChildren(frag);
    if (focused !== null) [...target.children].find((row) => row.title === focused)?.focus({ preventScroll: true });
  }
  function renderTabs() {
    let tabs = $("#note-tabs");
    if (!tabs) {
      tabs = make("div", undefined, "note-tabs");
      tabs.id = "note-tabs";
      $("#note-page").prepend(tabs);
    }
    tabs.replaceChildren();
    tabs.hidden = state.tabs.length < 2;
    for (const p of state.tabs) {
      const group = make(
        "span",
        undefined,
        "tab-group" + (p === state.note?.path ? " selected" : ""),
      );
      const tab = button(stem(p), () => navigate(p), "tab-name");
      tab.title = p;
      const close = button(
        "×",
        async () => {
          if (!(await guard())) return;
          const idx = state.tabs.indexOf(p);
          if (idx < 0) return;
          state.tabs.splice(idx, 1);
          storage.set(localKey("tabs"), state.tabs);
          if (p === state.note?.path) {
            const other = state.tabs[Math.max(0, idx - 1)];
            if (other) {
              await navigate(other);
              return;
            }
            state.note = null;
            state.draft = "";
            show("notes");
            renderTree();
            drawMetrics();
          }
          renderTabs();
        },
        "tab-close",
      );
      close.title = "Close" + " " + stem(p);
      close.setAttribute("aria-label", close.title);
      group.append(tab, close);
      tabs.append(group);
    }
    tabs
      .querySelector(".selected")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const section = (title) => {
    const block = make("section", undefined, "detail-section");
    block.append(make("h3", title));
    return block;
  };
  const detailLink = (label, icon, fn) => {
    const b = button("", fn, "detail-link");
    b.append(symbol(icon), make("span", label));
    return b;
  };
  let mapSize;
  function details() {
    if (state.view !== "notes") return;
    mapSize?.disconnect();
    const body = $("#detail-body");
    body.replaceChildren();
    if (!state.note) {
      body.append(
        make(
          "p",
          "Select a note to see its links and headings.",
          "detail-empty",
        ),
      );
      return;
    }
    const n = state.note,
      links = n.links || [],
      back = n.backlinks || [],
      notes = new Set([
        ...links.filter((x) => x.path).map((x) => x.path),
        ...back.map((x) => x.path),
      ]);
    notes.delete(n.path);
    const neighborhood = section("Local graph"),
      map = make("canvas", undefined, "mini-map");
    map.title = "Open this note's neighborhood";
    map.setAttribute("aria-label", "Note links");
    map.onclick = () => action(() => openGraph(n.path));
    neighborhood.append(
      map,
      detailLink(
        count(notes.size, "connected note"),
        "graph",
        () => openGraph(n.path),
      ),
    );
    body.append(neighborhood);
    // The inspector can start hidden, or move to a different width while open.
    mapSize = new ResizeObserver(() => {
      if (!map.isConnected || !map.clientWidth) return;
      const w = map.clientWidth,
        h = map.clientHeight,
        ratio = window.devicePixelRatio || 1;
      map.width = w * ratio;
      map.height = h * ratio;
      const ctx = map.getContext("2d");
      ctx.scale(ratio, ratio);
      const cx = w / 2,
        cy = h / 2;
      [...notes].slice(0, 12).forEach((p, i, a) => {
        const phase = (i * 2 * Math.PI) / a.length + 0.45,
          x = cx + Math.cos(phase) * (w * 0.3 + (i % 2) * 5),
          y = cy + Math.sin(phase) * (h * 0.31);
        ctx.strokeStyle = "#92929a";
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, y, 3.7, 0, Math.PI * 2);
        ctx.fillStyle = window.BrainGraph.colors(i % 3);
        ctx.fill();
      });
      ctx.beginPath();
      ctx.arc(cx, cy, 6.3, 0, Math.PI * 2);
      ctx.fillStyle = getComputedStyle(map).getPropertyValue("--accent").trim();
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, 9.5, 0, Math.PI * 2);
      ctx.strokeStyle = "#92929a";
      ctx.stroke();
    });
    mapSize.observe(map);
    const outline = section("Outline");
    if (!state.outline.length) outline.append(make("p", "No headings."));
    for (const h of state.outline.slice(0, 60)) {
      const b = button(
        h.text,
        () => {
          mode("read");
          document.getElementById(h.id)?.scrollIntoView({ block: "start" });
        },
        "detail-link outline-row",
      );
      b.style.setProperty("--indent", Math.min(h.level - 1, 3) * 7 + "px");
      outline.append(b);
    }
    body.append(outline);
    for (const [label, items, forward] of [
      ["Backlinks", back, false],
      ["Outgoing links", links, true],
    ]) {
      const s = section(label + " · " + fmt(items.length));
      if (!items.length)
        s.append(
          make("p", forward ? "No outgoing links." : "No notes link here yet."),
        );
      for (const item of items.slice(0, 35))
        s.append(
          detailLink(
            item.title || item.target || stem(item.path),
            "link",
            () => (item.path ? navigate(item.path) : link(item.target)),
          ),
        );
      body.append(s);
    }
    const tags = section("Tags");
    const suggestions = section("Related notes");
    const cacheKey = state.root + "\n" + n.path + "\n" + n.revision;
    suggestions.hidden = true;
    body.append(suggestions);
    if (!relatedCache.has(cacheKey)) {
      if (relatedCache.size > 64) relatedCache.clear();
      relatedCache.set(
        cacheKey,
        api("related", { path: n.path, limit: 4 }).catch(() => null),
      );
    }
    relatedCache.get(cacheKey).then((result) => {
      if (
        !suggestions.isConnected ||
        state.note?.path !== n.path ||
        !result?.results?.length
      )
        return;
      for (const item of result.results) {
        const row = detailLink(item.title || stem(item.path), "notes", () =>
          navigate(item.path),
        );
        row.title = item.reason || item.path;
        suggestions.append(row);
      }
      suggestions.hidden = false;
    });
    const chips = make("div", undefined, "tag-list");
    for (const t of n.tags || [])
      chips.append(
        button(
          "#" + t.replace(/^#/, ""),
          () => search("#" + t.replace(/^#/, "")),
          "tag-pill",
        ),
      );
    if (!chips.childNodes.length) chips.append(make("p", "No tags."));
    tags.append(chips);
    body.append(tags);
    const bookmark = detailLink(
      state.bookmarks.includes(n.path) ? "Remove bookmark" : "Bookmark note",
      "bookmark",
      toggleBookmark,
    );
    body.append(bookmark);
  }
  function toggleBookmark() {
    if (!state.note) return;
    const p = state.note.path,
      i = state.bookmarks.indexOf(p);
    if (i >= 0) state.bookmarks.splice(i, 1);
    else state.bookmarks.push(p);
    storage.set(localKey("bookmarks"), state.bookmarks);
    details();
    toast(i >= 0 ? "Bookmark removed" : "Note bookmarked");
  }
  async function search(initial = "") {
    const item = await picker(
      "Search notes",
      "Search titles, text and #tags",
      async (q) => {
        if (!q.trim())
          return [
            ...new Set(
              [...state.history]
                .reverse()
                .concat(state.notes.map((n) => n.path)),
            ),
          ]
            .slice(0, 48)
            .map((p) => ({ label: stem(p), detail: p, path: p }));
        const data = await api("search", { query: q, limit: 45 });
        return data.results.map((r) => ({
          path: r.path,
          label: r.title,
          detail: r.path + (r.snippet ? " · " + r.snippet : ""),
        }));
      },
      initial,
    );
    if (item) await navigate(item.path);
  }
  function editFormat(f) {
    const t = $("#editor"),
      start = t.selectionStart,
      end = t.selectionEnd,
      selected = t.value.slice(start, end),
      rules = {
        bold: ["**", "**"],
        italic: ["*", "*"],
        heading: ["## ", ""],
        link: ["[[", "]]"],
        code: ["`", "`"],
        task: ["- [ ] ", ""],
      };
    const rule = rules[f];
    if (!rule) return;
    const text = rule[0] + selected + rule[1];
    t.setRangeText(text, start, end, "end");
    change(t.value);
    t.focus();
    t.setSelectionRange(
      start + rule[0].length,
      start + rule[0].length + selected.length,
    );
  }
  function insertText(text) {
    if (!state.note) return;
    mode("edit");
    const t = $("#editor");
    t.setRangeText(text, t.selectionStart, t.selectionEnd, "end");
    change(t.value);
    t.focus();
  }
  async function template() {
    if (!state.note) return;
    const opts = [
      {
        label: "Meeting note",
        text:
          "\n## Meeting\n\n**Date** " +
          new Date().toLocaleDateString() +
          "\n\n## Discussion\n\n- \n\n## Actions\n\n- [ ] \n",
      },
      {
        label: "Project brief",
        text: "\n## Outcome\n\n\n## Next steps\n\n- [ ] \n",
      },
      ...state.notes
        .filter((n) => state.profile?.templates ? n.path.startsWith(state.profile.templates+"/") : /(^|\/)templates?\//i.test(n.path))
        .map((n) => ({ label: n.title, detail: n.path, path: n.path })),
    ];
    const v = await picker("Insert template", "Filter templates", (q) =>
      opts.filter((o) => o.label.toLowerCase().includes(q.toLowerCase())),
    );
    if (v)
      insertText(
        v.path ? window.BrainProfile.renderTemplate((await api("read", { path: v.path })).content,state.note.path,state.profile) : v.text,
      );
  }
  async function rename() {
    if (!state.note || !(await guard())) return;
    const old = state.note.path,
      p = await promptText(
        "Rename or move note",
        "Vault-relative path",
        old,
        "Rename",
      );
    if (!p || p === old) return;
    const data = await api("rename", {
      path: old,
      newPath: withExt(p),
      revision: state.note.revision,
    });
    state.tabs = state.tabs.map((x) => (x === old ? data.path : x));
    state.history = state.history.map((x) => (x === old ? data.path : x));
    state.bookmarks = state.bookmarks.map((x) => (x === old ? data.path : x));
    storage.set(localKey("bookmarks"), state.bookmarks);
    await list();
    await selectData(data, false);
    if(data.linkUpdate){
      const u=data.linkUpdate, skipped=u.skipped||[];
      const message="Updated "+u.links+" links in "+u.files+" files.";
      if(skipped.length||u.uninspected){
        await choose("Rename completed",message+" "+skipped.length+" files skipped, "+(u.uninspected||0)+" could not be inspected. "+skipped.slice(0,5).map(x=>x.path+" ("+x.reason+")").join(", "),[{label:"Done",value:true}]);
      }else toast(message);
    }
  }
  async function trash() {
    if (!state.note || !(await guard())) return;
    const p = state.note.path,
      ok = await choose("Move note to trash?", p, [
        { label: "Cancel", value: false },
        { label: "Move to trash", value: true, style: "danger" },
      ]);
    if (!ok) return;
    const r = await api("trash", { path: p, revision: state.note.revision });
    state.tabs = state.tabs.filter((x) => x !== p);
    state.history = state.history.filter((x) => x !== p);
    state.pos = state.history.length - 1;
    state.bookmarks = state.bookmarks.filter((x) => x !== p);
    storage.set(localKey("bookmarks"), state.bookmarks);
    state.note = null;
    await list();
    const next = state.tabs.at(-1) || state.notes[0]?.path;
    if (next) await navigate(next);
    else {
      show("notes");
      renderTree();
      drawMetrics();
    }
    toast("Moved to " + r.trashPath);
  }
  const graphCanvas = new window.BrainGraph.GraphCanvas(
    $("#graph-canvas"),
    (n) => action(() => pickNode(n)),
    (n) => action(() => openNode(n)),
  );
  const graphLimit = 155;
  function fill(select, options, value) {
    select.replaceChildren();
    for (const o of options) {
      const item = make("option", o.label);
      item.value = String(o.value ?? "");
      select.append(item);
    }
    select.value = value ?? "";
  }
  async function openGraph(focus = null, source = null) {
    if (!(await guard())) return;
    const g = state.graph;
    show("graph");
    status("Loading graph…");
    drawMetrics();
    const { sources } = await api("graph.sources");
    g.sources = (sources || []).filter((s) => s.available);
    g.source = source || (focus ? "notes" : g.source);
    if (!g.sources.some((s) => s.id === g.source))
      g.source = g.sources[0]?.id || "notes";
    fill(
      $("#graph-source"),
      g.sources.map((s) => ({ value: s.id, label: s.label })),
      g.source,
    );
    if (focus || source) {
      $("#graph-query").value = "";
      $("#graph-community").value = "";
      g.anchor = null;
    }
    await graphLoad(focus ? { focus } : {});
  }
  async function graphLoad({ focus = null } = {}) {
    const g = state.graph,
      version = ++g.version;
    status("Loading graph…");
    const query = $("#graph-query").value.trim(),
      community = $("#graph-community").value;
    const payload = { source: g.source, limit: graphLimit };
    if (query) payload.query = query;
    if (community) payload.community = community;
    if (focus) {
      payload.id = focus;
      payload.depth = 1;
    }
    const data = await api(focus ? "graph.neighbors" : "graph.view", payload);
    if (g.version !== version || state.view !== "graph") return;
    g.detail = null;
    g.selected = null;
    paintGraph(data, community);
    if (focus) {
      const target = (data.nodes || []).find((n) => n.id === focus);
      if (target) await pickNode(target);
    }
  }
  function paintGraph(data, selectedCommunity) {
    const g = state.graph;
    g.view = data;
    const nodes = data.nodes || [],
      edges = data.edges || [];
    const options = [
      { value: "", label: "All communities" },
      ...(data.communities || []).map((c) => ({
        value: c.id,
        label: c.label + " (" + fmt(c.count) + ")",
      })),
    ];
    fill($("#graph-community"), options, selectedCommunity);
    fill(
      $("#graph-nodes"),
      [
        { value: "", label: "Choose a node…" },
        ...nodes.map((n) => ({ value: n.id, label: n.label })),
      ],
      "",
    );
    graphCanvas.pick(null);
    graphCanvas.set(data);
    $("#graph-message").hidden = !!nodes.length;
    $("#graph-message").textContent = "No nodes match this view.";
    $("#graph-count").textContent =
      fmt(nodes.length) + " of " + count(data.totalNodes ?? nodes.length, "node") +
      " · " + count(edges.length, "visible edge");
    status(g.sources.find((x) => x.id === g.source)?.label || "Graph ready");
    graphDetails();
  }
  async function pickNode(n) {
    const g = state.graph;
    g.selected = n;
    g.detail = null;
    graphCanvas.pick(n.id);
    $("#graph-nodes").value = n.id;
    graphDetails();
    const version = g.version;
    const result = await api("graph.detail", { source: g.source, id: n.id });
    if (g.version === version && g.selected?.id === n.id) {
      g.detail = result;
      graphDetails();
    }
  }
  function graphFile(path) {
    if (typeof path !== "string" || !path || /^[\\/]|^[a-z]:/i.test(path))
      return null;
    const relative = path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (relative.split("/").includes("..")) return null;
    return notePath(relative) ||
      state.files.some((file) => file.path === relative) ||
      window.BrainSource?.supports(relative)
      ? relative
      : null;
  }
  async function openNode(n) {
    const file = graphFile(n?.path);
    if (file) await openFile(file);
    else if (n) await pickNode(n);
  }
  function graphDetails() {
    if (state.view !== "graph") return;
    mapSize?.disconnect();
    const g = state.graph,
      body = $("#detail-body");
    body.replaceChildren();
    const scope = section("Source"),
      lookup = g.sources.find((s) => s.id === g.source);
    scope.append(make("p", lookup?.label || "Loading graph…"));
    body.append(scope);
    const selected = section("Selected node");
    if (!g.selected) {
      selected.append(
        make("p", "Select a node to inspect its neighbors and find a path."),
      );
      body.append(selected);
      return;
    }
    const node = g.selected;
    const metadata = g.detail?.node;
    selected.append(
      make("strong", node.label),
      make("p", node.path || node.id),
      make(
        "p",
        fmt(node.degree) + " links" + (node.kind ? " · " + node.kind : ""),
      ),
    );
    if (metadata?.description) selected.append(make("p", metadata.description));
    if (metadata?.sourceLocation)
      selected.append(make("p", String(metadata.sourceLocation)));
    if (metadata?.communityLabel)
      selected.append(make("p", "Community · " + metadata.communityLabel));
    if (graphFile(node.path))
      selected.append(button("Open file", () => openNode(node)));
    selected.append(
      button("Show neighbors", () => graphLoad({ focus: node.id })),
    );
    body.append(selected);
    const paths = section("Find a path");
    paths.append(
      make(
        "p",
        g.anchor ? "From " + g.anchor.label : "Choose where the path starts.",
      ),
    );
    if (g.anchor && g.anchor.id !== node.id)
      paths.append(
        button("Find path here", async () => {
          const data = await api("graph.path", {
            source: g.source,
            from: g.anchor.id,
            to: node.id,
          });
          if (!data.found) {
            toast("No connecting path was found.");
            return;
          }
          const nodes = data.path || [];
          g.selected = null;
          g.detail = null;
          paintGraph(
            {
              nodes,
              edges: data.edges || [],
              communities: g.view?.communities || [],
              totalNodes: g.view?.totalNodes || nodes.length,
            },
            "",
          );
          status("Shortest path · " + Math.max(0, nodes.length - 1) + " steps");
        }),
      );
    paths.append(
      button(g.anchor ? "Change start" : "Start here", () => {
        g.anchor = node;
        graphDetails();
      }),
    );
    body.append(paths);
    const adjacent = section("Neighbors");
    if (!g.detail) adjacent.append(make("p", "Loading…"));
    else if (!g.detail.neighbors?.length)
      adjacent.append(make("p", "No connected nodes."));
    else {
      for (const item of g.detail.neighbors.slice(0, 30)) {
        adjacent.append(
          detailLink(item.label, "graph", async () => {
            if (g.view.nodes.some((n) => n.id === item.id))
              await pickNode(item);
            else await graphLoad({ focus: item.id });
          }),
        );
      }
    }
    body.append(adjacent);
    if (g.detail?.relations?.length) {
      const relations = section("Relationships");
      const labels = new Map(
        (g.detail.neighbors || []).map((n) => [n.id, n.label]),
      );
      for (const edge of g.detail.relations.slice(0, 30)) {
        const outgoing = edge.source === node.id;
        const peer = outgoing ? edge.target : edge.source;
        const line = make("div", undefined, "edge-detail");
        line.append(
          make("strong", (outgoing ? "→ " : "← ") + (labels.get(peer) || peer)),
        );
        line.append(
          make(
            "p",
            [edge.relation, edge.confidence].filter(Boolean).join(" · "),
          ),
        );
        if (edge.source_file) {
          const file = graphFile(edge.source_file);
          line.append(
            file
              ? detailLink(file, "file", () => openFile(file))
              : make("p", edge.source_file),
          );
        }
        relations.append(line);
      }
      body.append(relations);
    }
  }
  async function versions() {
    if (!state.note || !(await guard())) return;
    const path = state.note.path;
    const { items } = await api("history.list", { path });
    if (!items.length) {
      toast("No saved versions yet.");
      return;
    }
    const item = await picker(
      "Note version history",
      "Filter saved versions",
      (q) =>
        items
          .filter((i) => String(i.date).includes(q))
          .map((i) => ({
            label: String(i.date),
            detail: fmt(i.size) + " bytes",
            id: i.id,
          })),
    );
    if (!item) return;
    const previous = await api("history.read", { path, id: item.id });
    const ok = await modal("Saved version", (box, done) => {
      box.append(
        make("p", item.label + " · " + path, "dialog-copy"),
        make("pre", previous.content, "version-preview"),
      );
      const bar = make("div", undefined, "dialog-actions"),
        cancel = make("button", "Close", "button outline"),
        restore = make("button", "Restore this version", "button primary");
      cancel.onclick = () => done(false);
      restore.onclick = () => done(true);
      bar.append(cancel, restore);
      box.append(bar);
      return cancel;
    });
    if (ok) {
      const d = await api("history.restore", {
        path,
        id: item.id,
        revision: state.note.revision,
      });
      await list();
      await selectData(d, false);
      toast("Version restored");
    }
  }
  async function restoreTrash() {
    if (!(await guard())) return;
    const { items } = await api("trash.list");
    if (!items.length) {
      toast("The vault trash is empty.");
      return;
    }
    const size = n => n < 1024 ? fmt(n) + " B" : (n / 1024).toLocaleString("en-US", { maximumFractionDigits: 1 }) + " KiB";
    const total = size(items.reduce((sum, x) => sum + (x.size || 0), 0));
    const item = await picker(
      "Restore from trash" + (diskDrafts() ? " · " + fmt(items.length) + " · " + total : ""),
      "Filter trashed notes",
      (q) => {
        const rows = items
          .filter((x) => x.path.toLowerCase().includes(q.toLowerCase()))
          .map((x) => ({
            label: x.path,
            detail: (diskDrafts() ? size(x.size || 0) + " · " : "") + x.trashPath,
            id: x.trashPath,
          }));
        if (!q && diskDrafts()) rows.push({
          empty: true, label: "Empty trash…",
          detail: "Notes with a verified deletion date expire after 30 days.",
        });
        return rows;
      },
    );
    if (item?.empty) {
      const ok = await choose("Delete permanently?",
        "All listed items will be deleted permanently." + " (" + items.length + " · " + total + ")",
        [{ label: "Cancel", value: false }, { label: "Delete permanently", value: true, style: "danger" }]);
      if (ok) {
        await api("trash.empty", {root: state.root, items});
        toast("Trash cleared.");
      }
      return;
    }
    if (item) {
      const restored = await api("restore", { trashPath: item.id });
      await list();
      await selectData(restored);
      toast("Note restored");
    }
  }
  async function refresh() {
    if (!(await guard())) return;
    const path = state.note?.path;
    await list(true);
    if (state.view === "graph") {
      await openGraph();
      return;
    }
    if (path && notePath(path))
      await selectData(await api("read", { path }), false);
    else if (state.notes[0]) await navigate(state.notes[0].path);
    else {
      state.note = null;
      show("notes");
      drawMetrics();
    }
    toast("Vault refreshed");
  }
  async function invoke(id) {
    switch (id) {
      case "appearance": {
        const pref = await choose(
          "Appearance",
          "Choose the color scheme for this workspace.",
          [
            { label: "Paper", value: "light" },
            { label: "Dark", value: "dark" },
            { label: "Use system", value: "system" },
          ],
        );
        if (pref) {
          storage.set("ia-brain/theme", pref);
          applyTheme();
        }
        break;
      }
      case "find": {
        if (!state.note) break;
        show("notes");
        const selected = await picker(
          "Find in current note",
          "Find text or a heading",
          (query) => {
            const rows = state.draft.split(/\r?\n/);
            return rows
              .map((line, index) => ({
                label: line.trim(),
                detail: "Line " + (index + 1),
                index,
              }))
              .filter(
                (row) =>
                  row.label &&
                  (query
                    ? row.label.toLowerCase().includes(query.toLowerCase())
                    : row.label.startsWith("#")),
              )
              .slice(0, 80);
          },
        );
        if (selected) {
          mode("edit");
          const editor = $("#editor"),
            rows = editor.value.split("\n");
          const start = rows
            .slice(0, selected.index)
            .reduce((sum, line) => sum + line.length + 1, 0);
          editor.focus();
          editor.setSelectionRange(start, start + rows[selected.index].length);
          editor.scrollTop =
            (editor.scrollHeight / editor.value.split("\n").length) *
              selected.index -
            editor.clientHeight / 3;
        }
        break;
      }
      case "read":
        if (state.note) {
          if (!(await save(true))) return;
          mode("read");
        }
        break;
      case "edit":
        if (state.note) mode("edit");
        break;
      case "split":
        if (state.note) mode("split");
        break;
      case "notes":
        show("notes");
        if (state.note) mode(state.mode);
        drawMetrics();
        break;
      case "open":
        return switchVault();
      case "demo":
        return switchVault(true);
      case "save":
        if (await save(true)) toast("Saved locally");
        break;
      case "new":
        return state.root ? createNote() : switchVault();
      case "daily":
        return daily();
      case "folder": {
        const p = await promptText("New folder", "Vault-relative folder name");
        if (!p) return;
        await api("mkdir", { path: p });
        state.expanded.add(p);
        await list();
        toast("Folder created");
        break;
      }
      case "rename":
        return rename();
      case "trash":
        return trash();
      case "refresh":
        return refresh();
      case "search":
        return search();
      case "graph":
        return openGraph();
      case "native-atlas":
        if(await guard())return api("atlas.open");
        break;
      case "vault-tools": {
        const names=new Set(["atlas","engine","retrieval","sync","profile","properties","compose","collections","publish"]);
        const choice=await picker("Vault tools","Find a tool",(q)=>commands.filter(c=>names.has(c[0])&&c[1].toLowerCase().includes(q.toLowerCase())).map(c=>({label:c[1],id:c[0]})));
        if(choice)return performTool(choice.id);
        break;
      }
      case "engine":
      case "atlas":
      case "retrieval":
      case "sync":
      case "profile":
      case "properties":
      case "compose":
        return performTool(id);
      case "publish":
        if (!(await guard())) return;
        if (!window.BrainPublish)
          throw Error("The HTML export module could not be loaded.");
        launchExtension(() => window.BrainPublish.open(state.note?.path || ""));
        break;
      case "graph-query":
        if (!(await guard())) return;
        if (window.BrainGraphQuery)
          launchExtension(() =>
            window.BrainGraphQuery.open(state.graph.source || "notes"),
          );
        else throw Error("The graph query module could not be loaded.");
        break;
      case "build-code":
      case "build-concepts": {
        if (!(await guard())) return;
        const isCode = id === "build-code";
        const title = isCode ? "Code graph" : "Concept graph";
        status("Building " + title.toLowerCase() + "…");
        const result = await api(
          isCode ? "graph.buildCode" : "graph.buildConcepts",
        );
        await openGraph(null, result.source || (isCode ? "code" : "concepts"));
        const report = [title + " ready"];
        if (result.engine) report.push("Engine: " + result.engine);
        if (Number.isFinite(result.nodes))
          report.push(fmt(result.nodes) + " nodes");
        if (result.note) report.push(result.note);
        if (result.warning) report.push(result.warning);
        toast(report.join(" · "));
        break;
      }
      case "export-graph": {
        const data = await api("graph.export", { source: state.graph.source });
        await choose(
          "Graph exported",
          String(data.path) +
            "\n" +
            fmt(data.nodes) +
            " nodes · " +
            fmt(data.edges) +
            " edges",
          [{ label: "Done", value: true, style: "primary" }],
        );
        break;
      }
      case "canvas":
      case "collections": {
        if (!(await guard())) return;
        const ext =
          id === "canvas" ? window.BrainCanvas : window.BrainCollections;
        if (!ext?.open) throw Error("This module could not be loaded.");
        launchExtension(() => ext.open());
        break;
      }
      case "commands":
      case "more": {
        const items =
          id === "more"
            ? commands.filter((c) =>
                [
                  "rename",
                  "trash",
                  "attach",
                  "template",
                  "properties",
                  "compose",
                  "bookmark",
                  "publish",
                  "versions",
                  "trash-list",
                  "refresh",
                ].includes(c[0]),
              )
            : commands;
        const hit = await picker(
          id === "more" ? "Note actions" : "Commands",
          "Type a command…",
          (q) =>
            items
              .filter((c) => c[1].toLowerCase().includes(q.toLowerCase()))
              .map((c) => ({ id: c[0], label: c[1], key: c[2] })),
        );
        if (hit) await invoke(hit.id);
        break;
      }
      case "back":
        return backForward(-1);
      case "forward":
        return backForward(1);
      case "attach": {
        if (!state.note) return;
        const result = await api("chooseAttachment", { path: state.note.path });
        if (result.cancelled) return;
        const image = /\.(png|jpe?g|gif|webp|bmp)$/i.test(result.path);
        await list();
        insertText((image ? "!" : "") + "[[" + result.path + "]]");
        break;
      }
      case "versions":
        return versions();
      case "trash-list":
        return restoreTrash();
      case "template":
        return template();
      case "bookmark":
        return toggleBookmark();
      case "bookmarks": {
        const item = await picker("Bookmarks", "Filter bookmarks", (q) =>
          state.bookmarks
            .filter((p) => p.toLowerCase().includes(q.toLowerCase()))
            .map((p) => ({ label: stem(p), detail: p, path: p })),
        );
        if (item) await navigate(item.path);
        break;
      }
      case "reveal":
        await api("revealVault");
        break;
      case "sidebar": {
        const w = $("#workspace");
        if (compactFiles.matches)
          w.classList.toggle("force-sidebar");
        else {
          w.classList.toggle("hide-sidebar");
          storage.set(
            "ia-brain/sidebar-hidden",
            w.classList.contains("hide-sidebar"),
          );
        }
        syncPanes();
        if (compactFiles.matches) (w.classList.contains("force-sidebar") ? $(".close-files") : fileButton).focus();
        break;
      }
      case "inspector": {
        const a = $(".main-area");
        if (compactDetails.matches) {
          if (a.classList.contains("force-inspector")) return dismissPanes();
          a.classList.add("force-inspector");
        } else {
          a.classList.toggle("hide-inspector");
          storage.set(
            "ia-brain/inspector-hidden",
            a.classList.contains("hide-inspector"),
          );
        }
        syncPanes();
        if (compactDetails.matches) $("#inspector .icon-button").focus();
        break;
      }
    }
  }
  $("#vault-switch").onclick = () => action(() => switchVault());
  document
    .querySelectorAll("[data-action]")
    .forEach((b) => (b.onclick = () => action(() => invoke(b.dataset.action))));
  document.querySelectorAll("[data-format]").forEach((b) => {
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => editFormat(b.dataset.format);
  });
  $("#graph-source").onchange = (e) =>
    action(async () => {
      state.graph.source = e.target.value;
      state.graph.anchor = null;
      $("#graph-community").value = "";
      $("#graph-query").value = "";
      await graphLoad();
    });
  $("#graph-community").onchange = () => action(() => graphLoad());
  $("#graph-query").oninput = () => {
    clearTimeout(graphTimer);
    graphTimer = setTimeout(() => action(() => graphLoad()), 180);
  };
  $("#graph-nodes").onchange = (e) => {
    const n = state.graph.view?.nodes.find(
      (x) => String(x.id) === e.target.value,
    );
    if (n) action(() => pickNode(n));
  };
  $("#graph-clear").onclick = () =>
    action(async () => {
      state.graph.anchor = null;
      $("#graph-community").value = "";
      $("#graph-query").value = "";
      await graphLoad();
    });
  $("#zoom-in").onclick = () => graphCanvas.magnify(1.22);
  $("#zoom-out").onclick = () => graphCanvas.magnify(1 / 1.22);
  $("#fit").onclick = () => graphCanvas.fit();
  const workspace = $("#workspace"),
    split = $("#splitter");
  const buildMenu = $("#graph-build-menu");
  document.addEventListener("click", (e) => {
    if (
      buildMenu.open &&
      (!buildMenu.contains(e.target) ||
        e.target.closest(".graph-build-options button"))
    )
      buildMenu.open = false;
  });
  buildMenu.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && buildMenu.open) {
      buildMenu.open = false;
      buildMenu.querySelector("summary").focus();
      e.preventDefault();
    }
  });
  function resize(w) {
    const width = Math.max(168, Math.min(360, w));
    workspace.style.setProperty("--side", width + "px");
    split.setAttribute("aria-valuenow", width);
    storage.set("ia-brain/sidebar-width", width);
  }
  resize(storage.get("ia-brain/sidebar-width", 216));
  workspace.classList.toggle(
    "hide-sidebar",
    storage.get("ia-brain/sidebar-hidden", false),
  );
  $(".main-area").classList.toggle(
    "hide-inspector",
    storage.get("ia-brain/inspector-hidden", false),
  );
  const compactFiles = matchMedia("(max-width:1023px)");
  const compactDetails = matchMedia("(max-width:759px)");
  const filesPane = $("#sidebar"), mainArea = $(".main-area");
  const fileButton = $('[data-action="sidebar"]');
  function syncPanes() {
    const filesOpen = compactFiles.matches
      ? workspace.classList.contains("force-sidebar")
      : !workspace.classList.contains("hide-sidebar");
    const detailsOpen = compactDetails.matches
      ? mainArea.classList.contains("force-inspector")
      : !mainArea.classList.contains("hide-inspector");
    const filesOverlay = compactFiles.matches && filesOpen;
    const detailsOverlay = compactDetails.matches && detailsOpen;
    mainArea.inert = filesOverlay;
    for (const selector of [".topbar", "#main", "#statusbar"]) $(selector).inert = detailsOverlay;
    fileButton.setAttribute("aria-expanded", String(filesOpen));
    for (const b of document.querySelectorAll('[data-action="inspector"]'))
      b.setAttribute("aria-expanded", String(detailsOpen));
  }
  function dismissPanes(restore = true) {
    const files = workspace.classList.contains("force-sidebar");
    const details = mainArea.classList.contains("force-inspector");
    workspace.classList.remove("force-sidebar");
    mainArea.classList.remove("force-inspector");
    syncPanes();
    if (restore && files) fileButton.focus();
    else if (restore && details)
      $(state.view === "graph" ? '#graph-page [data-action="inspector"]' : '#note-page [data-action="inspector"]')?.focus();
  }
  for (const query of [compactFiles, compactDetails])
    query.addEventListener("change", () => dismissPanes(false));
  $(".close-files").onclick = $(".pane-shade").onclick = () => dismissPanes();
  filesPane.addEventListener("click", (event) => {
    if (event.target.closest("[data-action], #vault-switch, .tree-row:not([aria-expanded])"))
      dismissPanes();
  }, true);
  $("#inspector").addEventListener("click", (event) => {
    if (event.target.closest(".detail-link, .mini-map")) dismissPanes();
  }, true);
  $(".note-switch").addEventListener("keydown", (event) => {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const index = buttons.indexOf(event.target);
    const next = { ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3, Home: 0, End: 2 }[event.key];
    if (next === undefined || index < 0) return;
    event.preventDefault();
    buttons[next].focus();
    buttons[next].click();
  });
  $("#files").addEventListener("keydown", (event) => {
    const rows = [...event.currentTarget.querySelectorAll(".tree-row")];
    const index = rows.indexOf(event.target);
    const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1 }[event.key];
    if (index < 0) return;
    if (next !== undefined) {
      event.preventDefault();
      rows[Math.max(0, Math.min(next, rows.length - 1))]?.focus();
    } else if ((event.key === "ArrowRight" && event.target.getAttribute("aria-expanded") === "false")
        || (event.key === "ArrowLeft" && event.target.getAttribute("aria-expanded") === "true")) {
      event.preventDefault();
      event.target.click();
    }
  });
  syncPanes();

  split.onpointerdown = (e) => {
    split.setPointerCapture(e.pointerId);
    split.classList.add("drag");
  };
  split.onpointermove = (e) => {
    if (split.classList.contains("drag")) resize(e.clientX);
  };
  split.onpointerup = split.onpointercancel = () =>
    split.classList.remove("drag");
  split.onkeydown = (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      resize(
        Number(split.getAttribute("aria-valuenow")) +
          (e.key === "ArrowLeft" ? -10 : 10),
      );
    }
  };
  document.addEventListener("keydown", (e) => {
    if (
      dialog.open ||
      e.defaultPrevented ||
      document.querySelector("dialog[open]") ||
      window.BrainCollections?.isOpen?.() ||
      window.BrainCanvas?.isOpen?.() ||
      window.BrainGraphQuery?.isOpen?.()
    )
      return;
    if (e.key === "Escape" && (workspace.classList.contains("force-sidebar") || mainArea.classList.contains("force-inspector"))) {
      e.preventDefault();
      dismissPanes();
      return;
    }
    const mod = e.ctrlKey || e.metaKey,
      k = e.key.toLowerCase();
    let id = mod
      ? {
          n: "new",
          f: "find",
          s: "save",
          o: "open",
          k: "search",
          p: "commands",
          e: state.mode === "read" ? "edit" : "read",
        }[k]
      : null;
    if (e.key === "F5") id = "refresh";
    if (e.altKey && e.key === "ArrowLeft") id = "back";
    if (e.altKey && e.key === "ArrowRight") id = "forward";
    if (id) {
      e.preventDefault();
      action(() => invoke(id));
      return;
    }
    if (e.target === $("#editor") && mod && (k === "b" || k === "i")) {
      e.preventDefault();
      editFormat(k === "b" ? "bold" : "italic");
    }
  });
  window.brainOpenNote = (p) => action(() => navigate(p));
  if(window.brain?.nativeAtlas){
    document.querySelector('[data-action="native-atlas"]').hidden=false;
    window.addEventListener("brain-atlas-note",({detail})=>action(()=>{
      if(detail.root===state.root && typeof detail.path==="string")return navigate(detail.path);
    }));
  }
  const areaPicker = $("#area-picker");
  for (const button of document.querySelectorAll("#sidebar nav button:not([hidden])")) {
    const label = [...button.childNodes].filter(n => n.nodeType === Node.TEXT_NODE)
      .map(n => n.textContent.trim()).join("");
    areaPicker.add(new Option(label, button.dataset.action));
  }
  areaPicker.setAttribute("aria-label", "Workspace");
  areaPicker.onchange = () => {
    const target = areaPicker.value;
    areaPicker.value = state.view;
    action(() => invoke(target));
  };
  window.brainGoToLine=(line)=>{
    if(!state.note||!Number.isFinite(Number(line)))return;
    mode("edit");const t=$("#editor"),parts=t.value.split("\n"),index=Math.max(0,Math.min(parts.length-1,Math.floor(Number(line))-1));
    let offset=0;for(let i=0;i<index;i++)offset+=parts[i].length+1;
    t.focus();t.setSelectionRange(offset,offset+parts[index].length);t.scrollTop=Math.max(0,(index-3)*(parseFloat(getComputedStyle(t).lineHeight)||24));
  };
  async function performTool(id){
    if(!(await guard()))return;
    if(id==="atlas")return launchExtension(()=>window.BrainAtlas.open(state.note?.path||""));
    if(id==="engine")return launchExtension(()=>window.BrainWorkbench.open());
    if(id==="retrieval")return launchExtension(()=>window.BrainRetrieval.open(state.note?.path||""));
    if(id==="sync")return launchExtension(()=>window.BrainSync.open());
    if(id==="profile")return window.BrainProfile.open(state.profile);
    if(id==="collections")return launchExtension(()=>window.BrainCollections.open());
    if(id==="publish")return launchExtension(()=>window.BrainPublish.open(state.note?.path||""));
    if(!state.note)throw Error("Open a note first.");
    const t=$("#editor"),selection=state.mode==="read"?"":t.value.slice(t.selectionStart,t.selectionEnd);
    return launchExtension(()=>window.BrainNoteTools.open(state.note.path,id,{selectionStart:t.selectionStart,selectionEnd:t.selectionEnd},selection));
  }
  window.brainBeforeClose = () => {
    dialogFinish?.(null);
    const job = ongoing.then(async () => {
      clearTimeout(autoTimer);
      readOnly(true);
      try {
        return await guard();
      } finally {
        readOnly(false);
      }
    });
    ongoing = job.catch((e) => {
      toast(msg(e));
      return false;
    });
    return ongoing;
  };
  let closing = false;
  const darkPreference = matchMedia("(prefers-color-scheme:dark)");
  function applyTheme() {
    const host = document.documentElement.dataset.theme;
    const pref = ["light", "dark"].includes(host)
      ? host : embedded ? "dark" : storage.get("ia-brain/theme", "system");
    document.documentElement.classList.toggle(
      "dark",
      pref === "dark" || (pref === "system" && darkPreference.matches),
    );
    graphCanvas.draw();
    if (state.note && state.view === "notes") details();
  }
  new MutationObserver(applyTheme).observe(document.documentElement, {
    attributes: true, attributeFilter: ["data-theme"],
  });
  darkPreference.addEventListener("change", applyTheme);
  applyTheme();
  window.addEventListener("beforeunload", (e) => {
    if (
      !window.chrome?.webview &&
      (state.dirty || window.BrainCanvas?.isDirty?.())
    ) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("brain-close", async () => {
    if (closing) return;
    closing = true;
    try {
      if (await window.brainBeforeClose()) await api("closeReady");
      else await api("closeCancelled");
    } catch (e) {
      toast(msg(e));
    } finally {
      closing = false;
    }
  });
  action(async () => {
    if (!window.brain?.call)
      throw Error("The native AI Brain host is unavailable.");
    await enterVault(await api("current"));
    if(window.brain.nativeAtlas)await api("atlas.editorReady");
  }).then(() => {
    if (!state.root) show("notes");
  });
})();
