// Freestanding breadth-first traversal for the browser graph. The JS adapter
// supplies disjoint 4-byte aligned buffers starting at the module's heap base.
using U32 = unsigned int;
static_assert(sizeof(U32) == 4);
constexpr U32 absent = ~U32{0};

// Each CSR arc contains the neighbor index, original edge index and a bit mask.
// Mask 1 is outgoing, 2 is incoming and 3 permits either traversal.
extern "C" U32 brain_bfs(U32 nodes, U32 arcs, U32 edges, const U32* offsets,
                        const U32* adjacency, U32 start, U32 stop, U32 direction,
                        U32 maxDepth, U32* parent, U32* via, U32* depth, U32* queue) {
    if (!nodes || start >= nodes || (stop != absent && stop >= nodes) ||
        !direction || direction > 3 || !offsets || !adjacency || !parent || !via ||
        !depth || !queue || arcs > (128u * 1024 * 1024 / (3 * sizeof(U32)))) return absent;
    if (offsets[0] || offsets[nodes] != arcs) return absent;
    for (U32 i = 0; i < nodes; ++i) {
        parent[i] = absent;
        via[i] = absent;
        depth[i] = absent;
    }
    parent[start] = start;
    depth[start] = 0;
    queue[0] = start;
    U32 count = 1, first = 0, end = 1;
    for (U32 level = 0; level < maxDepth && first < end; ++level) {
        if (stop != absent && parent[stop] != absent) break;
        for (U32 cursor = first; cursor < end; ++cursor) {
            const U32 node = queue[cursor], beginArc = offsets[node], endArc = offsets[node+1];
            if (beginArc > endArc || endArc > arcs) return absent;
            for (U32 a = beginArc; a < endArc; ++a) {
                const U32* arc = adjacency + 3 * a;
                if (arc[0] >= nodes || arc[1] >= edges) return absent;
                const U32 neighbor = arc[0];
                if (!(arc[2] & direction) || parent[neighbor] != absent) continue;
                parent[neighbor] = node;
                via[neighbor] = arc[1];
                depth[neighbor] = level + 1;
                queue[count++] = neighbor;
            }
        }
        first = end;
        end = count;
    }
    return count;
}
