// Adapts the Graphify node IDs and ordered adjacency lists to a freestanding
// C++ breadth-first traversal. The module is embedded, so file:// works offline.
(() => {
  "use strict";
  const absent = 0xffffffff;
  const page = 65536;
  const maxMemory = 128 * 1024 * 1024;
  let exports, attempted = false, backend = "javascript", failure = "";
  let prepared = new WeakMap();

  function load() {
    if (attempted) return exports;
    attempted = true;
    try {
      if (!window.BrainWasmBytes) throw Error("No traversal module is bundled.");
      const raw = atob(window.BrainWasmBytes);
      const binary = Uint8Array.from(raw, c => c.charCodeAt(0));
      const module = new WebAssembly.Module(binary);
      const instance = new WebAssembly.Instance(module);
      const api = instance.exports;
      if (typeof api.brain_bfs !== "function" || !api.memory || !api.__heap_base)
        throw Error("Invalid traversal module.");
      exports = api;
    } catch (error) {
      failure = error.message || String(error);
    }
    return exports;
  }

  function prepare(graph, api) {
    const existing = prepared.get(graph);
    if (existing) return existing;
    const n = graph.nodes.size, edgeCount = graph.edges.length;
    if (!n || n >= absent || edgeCount >= absent) return null;

    // A self-loop has one CSR entry. Each other edge appears at both endpoints.
    let arcs = edgeCount * 2;
    for (const e of graph.edges) if (e.source === e.target) arcs--;
    const base = Math.ceil(Number(api.__heap_base.value) / 4);
    const offset = base, adjacency = offset + n + 1, parent = adjacency + 3 * arcs;
    const via = parent + n, depths = via + n, queue = depths + n, end = (queue + n) * 4;
    if (!Number.isSafeInteger(end) || end > maxMemory) return null;
    if (end > api.memory.buffer.byteLength) {
      api.memory.grow(Math.ceil((end - api.memory.buffer.byteLength) / page));
    }
    const heap = new Uint32Array(api.memory.buffer);
    const ids = [...graph.nodes.keys()], indices = new Map(ids.map((id, idx) => [id, idx]));
    let arc = 0;
    for (let i = 0; i < n; ++i) {
      heap[offset+i] = arc;
      const id = ids[i];
      for (const [neighbor, edgeIds] of graph.adjacent.get(id)) {
        const target = indices.get(neighbor);
        if (target === undefined) throw Error("Unknown graph neighbor.");
        for (const edgeId of edgeIds) {
          if (arc >= arcs || !graph.edges[edgeId]) throw Error("Invalid graph adjacency.");
          const edge = graph.edges[edgeId], at = adjacency + arc * 3;
          heap[at] = target;
          heap[at+1] = edgeId;
          heap[at+2] = graph.directed
            ? (edge.source === id ? 1 : 0) | (edge.target === id ? 2 : 0) : 3;
          arc++;
        }
      }
    }
    if (arc !== arcs) throw Error("Incomplete graph adjacency.");
    heap[offset+n] = arc;
    const buffers = {n,arcs,edgeCount,offset,adjacency,parent,via,depths,queue,ids,indices};
    // All graphs share one arena. Only the last prepared layout is resident.
    prepared = new WeakMap([[graph,buffers]]);
    return buffers;
  }

  function walk(graph, start, direction, depthLimit, stop) {
    backend = "javascript";
    const api = load();
    if (!api) return null;
    try {
      const b = prepare(graph,api);
      if (!b) { failure = "The graph exceeds the WebAssembly memory budget."; return null; }
      const startIndex = b.indices.get(start), stopIndex = stop === undefined ? absent : b.indices.get(stop);
      const mask = {out:1, in:2, both:3}[direction];
      if (startIndex === undefined || stopIndex === undefined || !mask) return null;
      const count = api.brain_bfs(b.n,b.arcs,b.edgeCount,b.offset*4,b.adjacency*4,
        startIndex,stopIndex,mask,Math.min(b.n,Math.max(0,depthLimit)),b.parent*4,b.via*4,b.depths*4,b.queue*4) >>> 0;
      if (count === absent || count > b.n) throw Error("Invalid graph traversal.");
      const heap = new Uint32Array(api.memory.buffer);
      const queue = [], previous = new Map(), via = new Map(), depths = new Map();
      for(let i=0;i<count;i++) {
        const vertex=heap[b.queue+i], id=b.ids[vertex];
        queue.push(id);
        previous.set(id,vertex===startIndex ? null : b.ids[heap[b.parent+vertex]]);
        if(vertex!==startIndex) via.set(id,heap[b.via+vertex]);
        depths.set(id,heap[b.depths+vertex]);
      }
      backend = "cpp-wasm"; failure = "";
      return {queue,previous,via,depths};
    } catch (error) {
      prepared = new WeakMap();
      failure = error.message || String(error);
      return null;
    }
  }
  window.BrainTraversal = {walk, get backend(){return backend;},
    get available(){return !!load();}, get reason(){return failure;}};
})();
