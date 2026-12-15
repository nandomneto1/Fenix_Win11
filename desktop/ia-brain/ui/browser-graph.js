/* Browser implementation of the IA Brain graph API. All file access is mediated
   by the chosen vault's adapter and each imported graph remains read-only. */
(() => {
  "use strict";
  const files = {
    graphify: "graphify-out/graph.json",
    atlas: "graphify-out/atlas.json",
    code: ".ia-brain/code-index/graphify-out/graph.json",
    concepts: ".ia-brain/concepts/graphify-out/graph.json"
  };
  const sources =
      {notes: "Note links", graphify: "Graphify", atlas: "Knowledge Atlas", code: "Code graph", concepts:"Concept graph"};
  const idOf = value => ["string", "number"].includes(typeof value) ? String(value) : "";
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const limitOf = (value, fallback, low, high) => Number.isFinite(Number(value)) && value != null ?
      Math.max(low, Math.min(high, Math.trunc(Number(value)))) :
      fallback;
  const labelKey = value => String(value).normalize("NFC").toLowerCase();
  function safePath(input) {
    const raw = idOf(input).replaceAll("\\", "/");
    if (!raw || raw.startsWith("/") || raw.includes(":") || raw.includes("\0"))
      return "";
    const parts = [];
    for (const part of raw.split("/")) {
      if (!part || part === ".")
        continue;
      if (part === "..") {
        if (!parts.length)
          return "";
        parts.pop();
      } else
        parts.push(part);
    }
    return parts.join("/");
  }
  function network(directed, multigraph = false) {
    return {
      nodes: new Map(),
      edges: [],
      adjacent: new Map(),
      groups: [],
      directed,
      multigraph,
      dropped: 0,
      inactive: 0
    };
  }
  function addNode(g, r, notes = false) {
    const id = idOf(r?.id);
    if (!id) {
      g.dropped++;
      return;
    }
    if (g.nodes.has(id))
      throw Error("The graph contains duplicate node identifiers.");
    const label = idOf(r.label ?? r.name) || id;
    const path = safePath(notes ? id : r.source_file ?? r.path);
    const node = {
      id,
      label,
      path,
      kind: idOf(r.node_kind ?? r.kind ?? r.file_type) || (notes ? "note" : "node"),
      community: idOf(r.community),
      degree: 0,
      communityLabel: idOf(r.community_name ?? r.community),
      description: idOf(r.description),
      sourceLocation: idOf(r.source_location),
      key: labelKey([label, id, path].join("\n"))
    };
    g.nodes.set(id, node);
    g.adjacent.set(id, new Map());
    return node;
  }
  function addEdge(g, r) {
    const source = idOf(r?.source), target = idOf(r?.target);
    if (!g.nodes.has(source) || !g.nodes.has(target)) {
      g.dropped++;
      return;
    }
    const edge = {
      source,
      target,
      relation: idOf(r.relation ?? r.relation_type) || "links to",
      confidence: idOf(r.confidence)
    };
    for (const k
             of ["source_file", "source_location", "relation_type", "confidence_score", "weight",
                 "navigation_only", "factual_validation", "record_id"]) {
      if (Object.hasOwn(r, k) && ["boolean", "string", "number"].includes(typeof r[k]))
        edge[k] = r[k];
    }
    const i = g.edges.push(edge) - 1;
    const attach = (a, b) => {
      const neighbors = g.adjacent.get(a);
      if (!neighbors.has(b))
        neighbors.set(b, []);
      neighbors.get(b).push(i);
    };
    attach(source, target);
    if (source !== target)
      attach(target, source);
  }
  function detectGroups(g) {
    const ids = [...g.nodes.keys()].sort(cmp), labels = new Map(ids.map(i => [i, i]));
    for (let pass = 0; pass < 24; pass++) {
      let changed = false;
      for (const id of ids) {
        const votes = new Map(), current = labels.get(id);
        for (const neighbor of g.adjacent.get(id).keys()) {
          const value = labels.get(neighbor);
          votes.set(value, (votes.get(value) || 0) + 1);
        }
        let best = current, score = votes.get(current) || 0;
        for (const [candidate, count] of votes) {
          if (count > score || (count === score && best !== current && cmp(candidate, best) < 0)) {
            best = candidate;
            score = count;
          }
        }
        if (best !== current) {
          labels.set(id, best);
          changed = true;
        }
      }
      if (!changed)
        break;
    }
    const hubs = new Map();
    for (const id of ids) {
      const label = labels.get(id), node = g.nodes.get(id), hub = hubs.get(label);
      if (node.degree && (!hub || node.degree > hub.degree))
        hubs.set(label, node);
    }
    for (const n of g.nodes.values()) {
      const hub = hubs.get(labels.get(n.id));
      n.community = hub ? "cluster:" + hub.id : "isolated";
      n.communityLabel = hub?.label || "Unlinked notes";
    }
  }
  function finish(g, autogroup) {
    for (const n of g.nodes.values())
      n.degree = g.adjacent.get(n.id).size;
    if (autogroup && ![...g.nodes.values()].some(n => n.community))
      detectGroups(g);
    const groups = new Map();
    for (const n of g.nodes.values()) {
      if (!n.community)
        continue;
      if (!groups.has(n.community))
        groups.set(
            n.community, {id: n.community, label: n.communityLabel || n.community, count: 0});
      const c = groups.get(n.community);
      c.count++;
      if (c.label === c.id && n.communityLabel)
        c.label = n.communityLabel;
    }
    g.groups = [...groups.values()].sort((a, b) => b.count - a.count || cmp(a.id, b.id));
    return g;
  }
  function importGraph(data, notes = false) {
    if (!data || !Array.isArray(data.nodes) ||
        (!Array.isArray(data.links) && !Array.isArray(data.edges)))
      throw Error("Expected a node-link graph with nodes and links or edges arrays.");
    const g = network(data.directed === true || notes, data.multigraph === true);
    for (const n of data.nodes)
      addNode(g, n, notes);
    for (const e of (data.links ?? data.edges))
      addEdge(g, e);
    g.inactive = Array.isArray(data.inactive_links) ? data.inactive_links.length : 0;
    return finish(g, true);
  }
  function importAtlas(a, ref) {
    if (!a?.root?.id || (!Array.isArray(a.areas) && !Array.isArray(a.groups)))
      throw Error("Expected an Atlas root and an areas or groups array.");
    const g = network(true, true), edges = [], seen = new Set();
    addNode(g, {...a.root, kind: "root"});
    for (const row of a.areas || []) {
      addNode(g, {...row, kind: row.kind || "area", community: row.id, community_name: row.label});
      if (row.parent)
        edges.push([row.parent, row.id, "contains"]);
    }
    for (const row of a.groups || []) {
      addNode(g, {
        ...row,
        kind: row.kind || "group",
        community: row.area,
        community_name: g.nodes.get(idOf(row.area))?.label
      });
      if (row.parent)
        edges.push([row.parent, row.id, "contains"]);
    }
    for (const [id, assignment] of Object.entries(a.assignments || {})) {
      const n = ref?.nodes.get(id);
      if (!g.nodes.has(id))
        addNode(g, {
          id,
          label: n?.label,
          path: n?.path,
          kind: n?.kind || "note",
          description: n?.description,
          source_location: n?.sourceLocation,
          community: assignment.area,
          community_name: g.nodes.get(idOf(assignment.area))?.label
        });
      const parent = ["leaf", "micro", "sub", "community", "area"]
                         .map(k => idOf(assignment[k]))
                         .find(val => g.nodes.has(val));
      if (parent && parent !== id)
        edges.push([parent, id, "contains"]);
    }
    for (const row of [...(a.bridges || []), ...(a.level_bridges || [])])
      edges.push([row.a, row.b, "atlas bridge"]);
    for (const [source, target, relation] of edges) {
      const key = JSON.stringify([source, target, relation]);
      if (!seen.has(key)) {
        seen.add(key);
        addEdge(g, {source, target, relation});
      }
    }
    return finish(g, false);
  }
  let active = null;
  function vaultCache(io) {
    const identity = io.identity();
    if (!active || active.identity !== identity)
      active = {
        identity,
        graphs: new Map(),
        noteInput: null,
        noteGraph: null,
        code: null,
        building: null
      };
    return active;
  }
  async function readData(io, path) {
    const text = await io.readText(path);
    if (typeof text !== "string")
      throw Error("Could not read " + path);
    try {
      return JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      throw Error("Invalid JSON in " + path);
    }
  }
  async function load(io, cache, source) {
    if (!Object.hasOwn(sources, source))
      throw Error("Unknown graph source.");
    if (source === "notes") {
      const data = await io.notesGraph();
      if (cache.noteInput !== data) {
        cache.noteGraph = importGraph(data, true);
        cache.noteInput = data;
      }
      return cache.noteGraph;
    }
    if (source === "code" && cache.code)
      return cache.code;
    const file = files[source];
    if (!await io.exists(file))
      throw Error("The graph source does not exist in this vault.");
    const stamp = JSON.stringify([
      await io.stamp(file),
      source === "atlas" && await io.exists(files.graphify) ? await io.stamp(files.graphify) : null
    ]);
    const last = cache.graphs.get(source);
    if (last?.stamp === stamp)
      return last.promise;
    const pending = (async () => {
      const data = await readData(io, file);
      if (source !== "atlas")
        return importGraph(data);
      const ref = await io.exists(files.graphify) ? await load(io, cache, "graphify") : null;
      return importAtlas(data, ref);
    })();
    const entry = {stamp, promise: pending};
    cache.graphs.set(source, entry);
    try {
      return await pending;
    } catch (e) {
      if (cache.graphs.get(source) === entry)
        cache.graphs.delete(source);
      throw e;
    }
  }
  function nodePublic(n, detail = false) {
    const {id, label, path, kind, degree, community} = n;
    const out = {id, label, path, kind, degree, community};
    if (detail)
      Object.assign(out, {
        description: n.description,
        sourceLocation: n.sourceLocation,
        communityLabel: n.communityLabel
      });
    return out;
  }
  function display(g, source, ids, limit, center) {
    const shortlist = ids.slice(0, limit), available = new Set(shortlist), edges = [];
    let visibleEdges = 0;
    for (const e of g.edges)
      if (available.has(e.source) && available.has(e.target)) {
        visibleEdges++;
        if (edges.length < 10000)
          edges.push(e);
      }
    return {
      source,
      totalNodes: g.nodes.size,
      totalEdges: g.edges.length,
      matched: ids.length,
      shown: shortlist.length,
      truncated: shortlist.length < ids.length,
      visibleEdges,
      edgesTruncated: visibleEdges > edges.length,
      discardedRecords: g.dropped,
      directed: g.directed,
      nodes: shortlist.map(id => nodePublic(g.nodes.get(id))),
      edges,
      communities: g.groups,
      ...(center ? {center} : {})
    };
  }
  function checkNode(g, id) {
    id = idOf(id);
    if (!g.nodes.has(id))
      throw Error("This graph node could not be found. Refresh the graph and try again.");
    return id;
  }
  function permitted(g, edge, id, d) {
    return d === "both" || !g.directed || (d === "out" ? edge.source === id : edge.target === id);
  }
  function direction(p) {
    const d = p.direction ?? "both";
    if (!["out", "in", "both"].includes(d))
      throw Error("Direction must be both, out, or in.");
    return d;
  }
  function walk(g, start, d, depth, stop) {
    const fast = window.BrainTraversal?.walk(g, start, d, depth, stop);
    if (fast) return fast;
    const queue = [start], previous = new Map([[start, null]]), via = new Map(), depths = new Map([[start,0]]);
    let left = 0, right = 1;
    for (let layer = 0; layer < depth && left < right && !previous.has(stop); layer++) {
      for (let i = left; i < right; i++)
        for (const [neighbor, eids] of g.adjacent.get(queue[i])) {
          if (previous.has(neighbor))
            continue;
          const edge = eids.find(idx => permitted(g, g.edges[idx], queue[i], d));
          if (edge !== undefined) {
            previous.set(neighbor, queue[i]);
            via.set(neighbor, edge);
            depths.set(neighbor, layer+1);
            queue.push(neighbor);
          }
        }
      left = right;
      right = queue.length;
    }
    return {queue, previous, via, depths};
  }
  function serialize(g, source) {
    return JSON.stringify({
      directed: g.directed,
      multigraph: g.multigraph,
      graph: {producer: "IA Brain V1", source},
      nodes: [...g.nodes.values()].map(n => ({
                                         id: n.id,
                                         label: n.label,
                                         node_kind: n.kind,
                                         source_file: n.path,
                                         source_location: n.sourceLocation,
                                         community: n.community,
                                         community_name: n.communityLabel,
                                         description: n.description
                                       })),
      links: g.edges
    });
  }
  // The portable edition extracts resolvable, file-level import statements.
  // A Graphify symbol graph generated elsewhere can also be opened directly.
  const sourceExt =
      /\.(?:c|cc|cxx|cpp|h|hh|hpp|cs|rs|go|swift|kt|java|py|mjs|cjs|jsx?|tsx?|rb|php|lua)$/i;
  const ignored = new Set([
    "node_modules", "third_party", "vendor", "venv", "dist", "build", "out", "target",
    "__pycache__", "userdata", "packages", "graphify-out"
  ]);
  function importPaths(text) {
    const paths = new Set();
    for (const line of text.split(/\r?\n/)) {
      let m = line.match(/^\s*#\s*include\s*"([^"]+)"/);
      if (m) {
        paths.add(m[1]);
        continue;
      }
      m = line.match(
          /^\s*(?:import\s+(?:[^'"]*?\sfrom\s*)?|export\s+[^'"]*?\sfrom\s*)['"]([^'"]+)['"]/);
      if (m) {
        paths.add(m[1]);
        continue;
      }
      m = line.match(/(?:^|[=;(]\s*)require\s*\(\s*['"]([^'"]+)['"]\s*\)/);
      if (m) {
        paths.add(m[1]);
        continue;
      }
      m = line.match(/^\s*(?:from\s+([.\w]+)\s+import\b|import\s+([\w.]+)(?:\s|$|,))/);
      if (m) {
        const word = m[1] || m[2], prefix = word.match(/^\.+/)?.[0]?.length || 0;
        const base = prefix ? "../".repeat(prefix - 1) : "";
        const name = word.slice(prefix).replaceAll(".", "/");
        if (name)
          paths.add(base + name);
        continue;
      }
      m = line.match(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/);
      if (m)
        paths.add(m[1]);
    }
    return paths;
  }
  async function buildCode(io, cache, p) {
    if (p.engine === "graphify")
      throw Error(
          "Graphify AST extraction requires the Windows edition. This edition supports a local file import index.");
    const filenames =
        (await io.listFiles())
            .map(f => safePath(typeof f === "string" ? f : f.path))
            .filter(
                f => sourceExt.test(f) &&
                    f.split("/").every(
                        part => !part.startsWith(".") && !ignored.has(part.toLowerCase())))
            .sort(cmp);
    if (!filenames.length)
      throw Error("This vault has no supported source files to index.");
    const aliases = new Map(), maxFile = 4 * 1024 * 1024, maxTotal = 512 * 1024 * 1024;
    const nodes = [], reads = [], links = [];
    let skipped = 0, total = 0;
    const addAlias = (alias, id) => {
      const key = labelKey(alias);
      if (!aliases.has(key))
        aliases.set(key, id);
      else if (aliases.get(key) !== id)
        aliases.set(key, null);
    };
    for (const id of filenames) {
      if (nodes.length >= 30000) {
        skipped++;
        continue;
      }
      const stamp = await io.stamp(id);
      const size = typeof stamp === "object" && stamp ? Number(stamp.size) : NaN;
      if (Number.isFinite(size) && (size > maxFile || total + size > maxTotal)) {
        skipped++;
        continue;
      }
      const contents = await io.readText(id);
      const bytes = Number.isFinite(size) ? size : new TextEncoder().encode(contents).length;
      if (bytes > maxFile || total + bytes > maxTotal) {
        skipped++;
        continue;
      }
      total += bytes;
      const name = id.split("/").pop();
      nodes.push({id, label: name, source_file: id, file_type: "code"});
      for (const alias of [id, name, id.replace(sourceExt, ""), name.replace(sourceExt, "")])
        addAlias(alias, id);
      reads.push([id, importPaths(contents)]);
    }
    if (!nodes.length)
      throw Error("The source files exceed the local import limits.");
    for (const [id, refs] of reads) {
      const folder = id.split("/").slice(0, -1).join("/"), linked = new Set();
      for (const ref of refs) {
        if (!ref || ref.length > 1024 || /^[A-Za-z]:|^\//.test(ref))
          continue;
        const local = safePath(folder ? folder + "/" + ref : ref), absolute = safePath(ref);
        for (const key of [local, absolute]) {
          if (!key)
            continue;
          const options = [key, key + "/index", key + "/__init__", key + "/mod"];
          if (/\.m?js$/i.test(key))
            options.push(key.replace(/\.m?js$/i, ".ts"), key.replace(/\.m?js$/i, ".tsx"));
          const target = options.map(k => aliases.get(labelKey(k))).find(Boolean);
          if (target) {
            if (id !== target)
              linked.add(target);
            break;
          }
        }
      }
      for (const target of linked)
        links.push({source: id, target, relation: "imports", confidence: "EXTRACTED"});
    }
    const raw = {
      directed: true,
      multigraph: false,
      graph: {producer: "IA Brain browser file import index"},
      nodes,
      links
    };
    if (typeof io.writeCodeGraph === "function") {
      await io.writeCodeGraph(JSON.stringify(raw));
      cache.code = null;
      cache.graphs.delete("code");
    } else {
      cache.code = importGraph(raw);
    }
    return {
      source: "code",
      engine: "browser",
      files: nodes.length,
      nodes: nodes.length,
      edges: links.length,
      skipped,
      warning: typeof io.writeCodeGraph === "function" ?
          "" :
          "Code graph is available in this session. Export it to keep a copy."
    };
  }
  function cite(g, n, edge) {
    const citation = {path: n.path, location: n.sourceLocation};
    if (edge) {
      citation.edge = edge;
      if (edge.source_file) {
        citation.path = edge.source_file;
        citation.location = edge.source_location || "";
      } else if (g.nodes.get(edge.source).path) {
        const src = g.nodes.get(edge.source);
        citation.path = src.path;
        citation.location = src.sourceLocation;
      }
    }
    return citation;
  }
  function queryContext(g, p, limit) {
    const query = labelKey(p.query ?? "");
    const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))].slice(0, 24);
    if (!terms.length)
      throw Error("Enter at least one search term.");
    const lexical = [];
    for (const n of g.nodes.values()) {
      const count = terms.reduce((total, term) => total + Number(n.key.includes(term)), 0);
      if (!count)
        continue;
      const score = 100 + Math.trunc(50 * count / terms.length) + (n.key.includes(query) ? 20 : 0) +
          (labelKey(n.label) === query ? 40 : 0);
      lexical.push({n, seed: n.id, score});
    }
    const byScore = (a, b) => b.score - a.score || b.n.degree - a.n.degree || cmp(a.n.id, b.n.id);
    lexical.sort(byScore);
    const seeds = lexical.slice(0, Math.min(6, limit)), hits = [...seeds],
          seen = new Set(seeds.map(r => r.n.id));
    for (const [rank, seed] of seeds.entries())
      for (const [id, edges] of g.adjacent.get(seed.n.id)) {
        if (seen.has(id))
          continue;
        seen.add(id);
        hits.push(
            {n: g.nodes.get(id), seed: seed.n.id, score: 80 - rank * 5, edge: g.edges[edges[0]]});
      }
    hits.sort(byScore);
    return {
      results: hits.slice(0, limit).map(hit => ({
                                          node: nodePublic(hit.n),
                                          score: hit.score,
                                          seed: hit.seed,
                                          reason: hit.edge ? "connection" : "match",
                                          citation: cite(g, hit.n, hit.edge)
                                        })),
      matchedSeeds: lexical.length,
      usedSeeds: seeds.length,
      totalCandidates: hits.length,
      truncated: hits.length > limit || lexical.length > seeds.length
    };
  }
  function affected(g, p, limit) {
    const id = checkNode(g, p.id), depth = limitOf(p.depth, 4, 1, 16), w = walk(g, id, "in", depth);
    const results = [];
    for (const at of w.queue.slice(1, limit + 1)) {
      const n = g.nodes.get(at), via = w.previous.get(at), distance = w.depths.get(at);
      results.push(
          {node: nodePublic(n), via, distance, citation: cite(g, n, g.edges[w.via.get(at)])});
    }
    return {
      start: nodePublic(g.nodes.get(id)),
      directed: g.directed,
      results,
      depth,
      total: w.queue.length - 1,
      truncated: w.queue.length - 1 > limit
    };
  }
  async function request(command, p = {}, io) {
    const cache = vaultCache(io);
    if (command === "graph.sources") {
      const rows = await Promise.all(Object.entries(sources).map(
          async ([id, label]) => ({
            id,
            label,
            available:
                id === "notes" || (id === "code" && !!cache.code) || await io.exists(files[id])
          })));
      return {sources: rows};
    }
    if (command === "graph.buildCode") {
      if (!cache.building)
        cache.building = buildCode(io, cache, p).finally(() => {
          cache.building = null;
        });
      return cache.building;
    }
    if(command==="graph.buildConcepts") {
      if(!window.BrainConcepts?.build) throw Error("The concept builder is unavailable.");
      if(!cache.conceptBuild) cache.conceptBuild=window.BrainConcepts.build(io).then(result=>{
        cache.graphs.delete("concepts");return result;
      }).finally(()=>{cache.conceptBuild=null;});
      return cache.conceptBuild;
    }
    const source = p.source ?? "notes", g = await load(io, cache, source),
          limit = limitOf(p.limit, 200, 1, 2000);
    if (command === "graph.query")
      return queryContext(g, p, limit);
    if (command === "graph.affected")
      return affected(g, p, limit);
    if (command === "graph.hubs" || command === "graph.report") {
      const nodes = [...g.nodes.values()].filter(n => !p.community || n.community === p.community);
      nodes.sort((a, b) => b.degree - a.degree || cmp(a.id, b.id));
      return {
        results: nodes.slice(0, limit).map(n => ({node: nodePublic(n), citation: cite(g, n)})),
        totalNodes: g.nodes.size,
        totalEdges: g.edges.length,
        communities: g.groups.length,
        directed: g.directed,
        discardedRecords: g.dropped
      };
    }
    if (command === "graph.integrity")
      return {
        source,
        totalNodes: g.nodes.size,
        totalEdges: g.edges.length,
        discardedRecords: g.dropped,
        inactiveLinks: g.inactive,
        valid: g.dropped === 0
      };
    if (command === "graph.view") {
      const query = labelKey(p.query ?? ""), group = idOf(p.community);
      const nodes = [...g.nodes.values()].filter(
          n => (!group || n.community === group) && (!query || n.key.includes(query)));
      nodes.sort(
          (a, b) => Number(!!query && labelKey(b.label) === query) -
                  Number(!!query && labelKey(a.label) === query) ||
              b.degree - a.degree || cmp(a.id, b.id));
      return display(g, source, nodes.map(n => n.id), limit);
    }
    if (command === "graph.neighbors") {
      const start = checkNode(g, p.id), depth = limitOf(p.depth, 1, 0, 8);
      return display(g, source, walk(g, start, direction(p), depth).queue, limit, start);
    }
    if (command === "graph.path") {
      const start = checkNode(g, p.from), stop = checkNode(g, p.to),
            w = walk(g, start, direction(p), g.nodes.size, stop);
      if (!w.previous.has(stop))
        return {found: false, path: [], edges: []};
      const ids = [], edges = [];
      for (let i = stop; i !== null; i = w.previous.get(i)) {
        ids.push(i);
        if (i !== start)
          edges.push(g.edges[w.via.get(i)]);
      }
      return {
        found: true,
        path: ids.reverse().map(i => nodePublic(g.nodes.get(i))),
        edges: edges.reverse()
      };
    }
    if (command === "graph.detail" || command === "graph.explain") {
      const id = checkNode(g, p.id), d = direction(p), neighbors = [], relations = [];
      let totalNeighbors = 0, totalRelations = 0;
      for (const [neighbor, eids] of g.adjacent.get(id)) {
        const live = eids.filter(i => permitted(g, g.edges[i], id, d));
        if (!live.length)
          continue;
        totalNeighbors++;
        totalRelations += live.length;
        if (neighbors.length < limit)
          neighbors.push(nodePublic(g.nodes.get(neighbor)));
        for (const i of live)
          if (relations.length < limit)
            relations.push(g.edges[i]);
      }
      return {
        node: nodePublic(g.nodes.get(id), true),
        ...(command === "graph.explain" ? {citation: cite(g, g.nodes.get(id))} : {}),
        neighbors,
        relations,
        totalNeighbors,
        totalRelations,
        truncated: totalNeighbors > limit || totalRelations > limit
      };
    }
    if (command === "graph.export") {
      const raw = (source === "graphify" || source==="concepts" || (source === "code" && !cache.code)) ?
          await io.readText(files[source]) :
          serialize(g, source);
      const path = await io.writeExport(
          source + "-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" +
              crypto.randomUUID() + ".json",
          raw);
      return {path, nodes: g.nodes.size, edges: g.edges.length};
    }
    throw Error("Unknown graph command.");
  }
  window.BrainWebGraph = request;
})();
