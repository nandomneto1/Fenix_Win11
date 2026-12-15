(() => {
  "use strict";
  let dialog;
  const call = (cmd, payload = {}) => window.brain.call(cmd, payload);
  const counted = (n, word, plural = word + "s") => n + " " + (n === 1 ? word : plural);
  const element = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text != null)
      e.textContent = text;
    if (cls)
      e.className = cls;
    return e;
  };
  function button(text, fn, cls) {
    const b = element("button", text, cls);
    b.type = "button";
    b.addEventListener("click", fn);
    return b;
  }
  function vaultFile(path) {
    return path && !/^[A-Za-z]:|^[\\/]|[\0]/.test(path) && !path.split(/[\\/]/).includes("..");
  }
  async function open(defaultSource = "notes") {
    if (dialog?.open)
      return;
    const box = dialog = element("dialog", null, "bq");
    box.setAttribute("aria-labelledby", "bq-title");
    document.body.append(box);
    const header = element("header", null, "bq-head");
    const title = element("h2", "Graph analysis");
    title.id = "bq-title";
    header.append(title, button("Close", () => box.close(), "bq-quiet"));
    const form = element("form", null, "bq-form");
    const scope = element("select");
    scope.setAttribute("aria-label", "Graph source");
    const search = element("input");
    search.type = "search";
    search.placeholder = "Search a topic or node";
    search.setAttribute("aria-label", "Graph query");
    const submit = element("button", "Search", "bq-primary");
    submit.type = "submit";
    const hubs = button("Hubs", () => run("hubs"), "bq-quiet");
    form.append(scope, search, submit, hubs);
    const status = element("p", "", "bq-status");
    status.setAttribute("role", "status");
    const list = element("div", null, "bq-results");
    box.append(header, form, status, list);
    let version = 0;
    box.addEventListener("close", () => {
      version++;
      box.remove();
      if (dialog === box)
        dialog = null;
    }, {once: true});
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (search.value.trim())
        run("query");
      else
        search.focus();
    });
    scope.addEventListener("change", () => run(search.value.trim() ? "query" : "hubs"));
    box.showModal();
    search.focus();

    function cite(parent, c) {
      if (!c)
        return;
      const edge = c.edge, parts = [];
      if (edge) {
        if (edge.relation)
          parts.push(edge.relation);
        if (edge.confidence)
          parts.push(edge.confidence);
        if (edge.confidence_score != null)
          parts.push("confidence " + edge.confidence_score);
        if (edge.navigation_only)
          parts.push("navigation link");
      }
      if (parts.length)
        parent.append(element("div", parts.join(" · "), "bq-meta"));
      if (c.path) {
        const label = c.path + (c.location ? " · " + c.location : "");
        if (vaultFile(c.path)) {
          const link = button(label, async () => {
            try {
              if (/\.md$/i.test(c.path) && window.brainOpenNote) {
                box.close();
                await window.brainOpenNote(c.path);
              } else if (window.BrainSource?.supports(c.path)) {
                await window.BrainSource.open(c.path);
              } else
                await call("openAttachment", {path: c.path});
            } catch (e) {
              if (box.open)
                status.textContent = e.message || String(e);
            }
          }, "bq-source");
          link.title = "Open cited source";
          parent.append(link);
        } else
          parent.append(element("div", label, "bq-meta"));
      }
    }
    function row(r, mode) {
      const card = element("article", null, "bq-card");
      const top = element("div", null, "bq-card-head");
      top.append(element("h3", r.node.label || r.node.id));
      const type = mode === "query" ?
          (r.reason === "match" ? "Text match" : "One link from a match") :
          mode === "affected" ? r.distance + " " + (r.distance === 1 ? "hop" : "hops") :
                                r.node.degree + " links";
      top.append(element("span", type, "bq-tag"));
      card.append(top);
      if (mode === "query" && r.reason === "connection")
        card.append(element("div", "Via " + r.seed, "bq-meta"));
      if (mode === "affected")
        card.append(element("div", "Via " + r.via, "bq-meta"));
      cite(card, r.citation);
      const actions = element("div", null, "bq-actions");
      actions.append(
          button("Explain", () => run("explain", r.node.id)),
          button("Trace incoming links", () => run("affected", r.node.id)));
      card.append(actions);
      return card;
    }
    async function run(mode, id) {
      const request = ++version;
      list.replaceChildren();
      status.textContent = "Reading graph…";
      try {
        const data = await call(
            "graph." + mode, {source: scope.value, id, query: search.value.trim(), limit: 24});
        if (request !== version || !box.open)
          return;
        if (mode === "explain") {
          status.textContent = data.node.label + " · " + counted(data.totalNeighbors,"neighbor") + " · " +
              counted(data.totalRelations,"relation");
          const card = element("article", null, "bq-card");
          if (data.node.description)
            card.append(element("p", data.node.description));
          cite(card, data.citation);
          card.append(button("Trace incoming links", () => run("affected", id), "bq-quiet"));
          list.append(card);
          for (const e of data.relations) {
            const peer = e.source === id ? e.target : e.source,
                  peerLabel = data.neighbors.find(n => n.id === peer)?.label || peer;
            const item = element("article", null, "bq-card");
            item.append(button(peerLabel, () => run("explain", peer), "bq-node"));
            const sourceNode = e.source === id ? data.node : data.neighbors.find(n => n.id === e.source);
            cite(item, {path: e.source_file || sourceNode?.path || "",
              location: e.source_location || sourceNode?.sourceLocation || "", edge: e});
            list.append(item);
          }
          return;
        }
        if (mode === "query")
          status.textContent = data.matchedSeeds ?
              counted(data.matchedSeeds,"text match","text matches") + " · showing context from " + data.usedSeeds :
              "No nodes matched these terms.";
        if (mode === "hubs")
          status.textContent = counted(data.totalNodes,"node") + " · " + counted(data.totalEdges,"edge") +
              " · ranked by distinct neighbors";
        if (mode === "affected")
          status.textContent = data.start.label + " · " + counted(data.total,data.directed ? "node" : "connected node") +
              (data.directed ? " reachable through incoming links" : "") +
              " within " + data.depth + " hops";
        for (const r of data.results)
          list.append(row(r, mode));
        if (mode === "affected" && !data.results.length)
          list.append(
              element("p", "No incoming connection was found within this depth.", "bq-empty"));
      } catch (e) {
        if (request === version && box.open)
          status.textContent = e.message || String(e);
      }
    }
    try {
      const {sources} = await call("graph.sources");
      if (!box.open)
        return;
      for (const s of sources.filter(s => s.available)) {
        const o = element("option", s.label);
        o.value = s.id;
        scope.append(o);
      }
      const desired = sources.find(s => s.available && s.id === defaultSource);
      if (desired)
        scope.value = desired.id;
      await run("hubs");
    } catch (e) {
      if (box.open)
        status.textContent = e.message || String(e);
    }
  }
  window.BrainGraphQuery = {open, isOpen: () => !!dialog?.open};
})();
