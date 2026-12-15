(() => {
  "use strict";
  const make = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  function button(label, action, cls = "button outline") {
    const b = make("button", label, cls);
    b.type = "button"; b.addEventListener("click", action); return b;
  }
  let active;
  async function open() {
    if (active?.open) return;
    const box = active = make("dialog", undefined, "brain-sync");
    box.setAttribute("aria-label", "Folder sync");
    const heading = make("header", undefined, "bs-heading");
    const close = button("Close", () => box.close());
    heading.append(make("h2", "Folder sync"), close);
    const hint = make("p", "Pair this vault with a folder on a USB drive, mounted share or OneDrive. For OneDrive, choose “Always keep on this device” for the folder.");
    const location = make("p", "Choose the folder that holds the other copy of your vault.", "bs-location");
    const settings = make("input"); settings.type = "checkbox";
    const include = make("label", undefined, "bs-option");
    include.append(settings, document.createTextNode(" Include Obsidian bookmarks, hotkeys, appearance and graph display settings"));
    const atlas = make("input"); atlas.type = "checkbox";
    const atlasLabel = make("label", undefined, "bs-option");
    atlasLabel.append(atlas, document.createTextNode(" Include curated Atlas, Graphify graph and saved node positions"));
    const scope = make("details");
    const description = make("p", "Sync includes Markdown, Canvas, Bases, common images, audio/video, documents, spreadsheets and PDFs. Private settings, plugins, hidden files, executables and generated indexes are excluded. Divergent edits are preserved in sibling conflict copies.");
    scope.append(make("summary", "Files included"), description);
    const status = make("p", "", "bs-status"); status.setAttribute("role", "status");
    const previewArea = make("div", undefined, "bs-list");
    const confirm = make("input"); confirm.type = "checkbox";
    const confirmLabel = make("label", undefined, "bs-option");
    confirmLabel.append(confirm, document.createTextNode(" I reviewed the files that will move to recovery."));
    confirmLabel.hidden = true;
    let peer = "", plan, busy = false, canChoose = !!window.chrome?.webview;
    const control = make("div", undefined, "bs-actions");
    const choose = button("Choose peer folder", async () => {
      await run(async () => {
        const result = await window.brain.call("sync.choose");
        if (result?.cancelled) return;
        peer = result?.path || result?.peer || result?.root || "Selected folder";
        location.textContent = peer;
        clearPlan();
        await preview();
      });
    });
    const refresh = button("Preview changes", () => run(preview));
    const apply = button("Apply sync", () => run(async () => {
      if (!plan) return;
      const applied = await window.brain.call("sync.apply", { token: plan.token, confirmDeletes: confirm.checked, includeSettings: settings.checked, includeAtlas: atlas.checked });
      clearPlan();
      try { await window.brain.call("refresh"); } catch { /* A manual refresh remains available. */ }
      status.textContent = "Synced. " + applied.applied + " file change" + (applied.applied === 1 ? "" : "s") + ".";
      if (applied.recoveryPath) status.textContent += " Recover moved files on the affected side under " + applied.recoveryPath + ".";
    }), "button primary");
    control.append(choose, refresh, apply);
    box.append(heading, hint, location, include, atlasLabel, scope, control, status, previewArea, confirmLabel);
    document.body.append(box);
    function controls() {
      choose.disabled = busy || !canChoose; refresh.disabled = busy || !peer; settings.disabled = busy; atlas.disabled = busy;
      apply.disabled = busy || !plan || (!plan.changes && !plan.needsCheckpoint) || (!!plan.deletes && !confirm.checked);
      close.disabled = busy;
    }
    function clearPlan() { plan = null; previewArea.replaceChildren(); confirm.checked = false; confirmLabel.hidden = true; controls(); }
    async function run(action) {
      if (busy) return; busy = true; controls();
      try { await action(); } catch (e) { clearPlan(); status.textContent = e.message || String(e); }
      finally { busy = false; controls(); }
    }
    async function preview() {
      clearPlan(); status.textContent = "Comparing file contents…";
      plan = await window.brain.call("sync.preview", { includeSettings: settings.checked, includeAtlas: atlas.checked });
      location.textContent = plan.local + "  ⇄  " + plan.peer;
      status.textContent = plan.changes + " file change" + (plan.changes === 1 ? "" : "s") + ". " + plan.conflicts + " conflicts. " + plan.deletes + " moves to recovery.";
      if (!plan.changes && plan.needsCheckpoint) status.textContent += " Apply to record this comparison.";
      if (plan.emptyRecovery) status.textContent += " One previously synced folder is empty. Its contents will be restored from the other folder.";
      confirmLabel.hidden = !plan.deletes;
      const results = document.createDocumentFragment();
      for (const row of plan.items) {
        const line = make("div", undefined, "bs-row"); line.append(make("strong", row.action), make("span", row.path));
        if (row.copy) line.append(make("small", "Conflict copy: " + row.copy));
        results.append(line);
      }
      if (plan.shown < plan.changes) results.append(make("p", "Showing the first " + plan.shown + " of " + plan.changes + " changes."));
      previewArea.replaceChildren(results); controls();
    }
    atlas.onchange = settings.onchange = () => { clearPlan(); status.textContent = "Preview again to compare the selected file groups."; };
    confirm.onchange = controls;
    box.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
    box.addEventListener("close", () => { active = undefined; box.remove(); }, {once:true});
    if (!canChoose) status.textContent = "Open IA Brain V1.exe to sync with USB, shared or OneDrive folders.";
    controls(); box.showModal(); (canChoose ? choose : close).focus();
  }
  window.BrainSync = {open};
})();
