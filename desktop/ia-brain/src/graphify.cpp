#include "graphify.hpp"
#include "graph_reader.hpp"
#include "profile.hpp"
#include "cloud_files.hpp"
#include "vault.hpp"
#include "json.hpp"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <fstream>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <numeric>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace brain {
namespace {
namespace fs = std::filesystem;
using Json = nlohmann::json;
using Index = size_t;
constexpr auto missing = std::numeric_limits<Index>::max();
constexpr uintmax_t fileLimit = 512ull * 1024 * 1024;

std::string utf8(const fs::path &path) {
    auto value = path.generic_u8string();
    return std::string(value.begin(), value.end());
}
std::string folded(std::string text) {
    if (text.empty())
        return text;
    int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                                    static_cast<int>(text.size()), nullptr, 0);
    if (!count)
        return text;
    std::wstring in(count, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), in.data(), count);
    int width = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, in.data(), count, nullptr, 0,
                              nullptr, nullptr, 0);
    if (!width)
        return text;
    std::wstring out(width, L'\0');
    LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, in.data(), count, out.data(), width, nullptr,
                  nullptr, 0);
    int bytes = WideCharToMultiByte(CP_UTF8, 0, out.data(), width, nullptr, 0, nullptr, nullptr);
    std::string result(bytes, '\0');
    WideCharToMultiByte(CP_UTF8, 0, out.data(), width, result.data(), bytes, nullptr, nullptr);
    return result;
}

std::string field(const Json &j, const char *key, std::string fallback = {}) {
    auto it = j.find(key);
    if (it == j.end() || it->is_null())
        return fallback;
    if (it->is_number())
        return it->dump();
    if (it->is_string())
        return it->get<std::string>();
    return fallback;
}

std::string notePath(const fs::path &root, const std::string &input) {
    if (input.empty() || input.find('\0') != std::string::npos)
        return {};
    auto p = fs::path(std::u8string(input.begin(), input.end())).lexically_normal();
    if (p.is_absolute())
        p = p.lexically_relative(root);
    if (p.empty() || p.has_root_path() || p == "." || *p.begin() == "..")
        return {};
    const auto value = utf8(p);
    if (value.find(':') != std::string::npos)
        return {};
    return value;
}

struct Node {
    std::string id, label, path, kind, community, communityLabel, searchKey;
    std::string description, location;
    bool atlasBranch{};
};
struct Edge {
    Index a, b;
    std::string relation, confidence, sourceFile, location;
    Json attributes;
};
struct Neighbor {
    Index node, edge;
};
struct Group {
    std::string id, label;
    size_t count{};
};
struct Network {
    std::vector<Node> nodes;
    std::vector<Edge> edges;
    std::unordered_map<std::string, Index> ids;
    std::vector<std::vector<Neighbor>> adjacent;
    std::vector<size_t> degree;
    std::vector<Group> groups;
    size_t dropped{}, duplicateIds{};
    bool directed{true}, multigraph{false};

    Index insert(Node n) {
        if (n.id.empty()) {
            ++dropped;
            return missing;
        }
        auto [it, added] = ids.try_emplace(n.id, nodes.size());
        if (!added) {
            ++duplicateIds;
            return it->second;
        }
        if (n.label.empty())
            n.label = n.id;
        n.searchKey = folded(n.label + "\n" + n.id + "\n" + n.path);
        nodes.push_back(std::move(n));
        return nodes.size() - 1;
    }
    void link(const std::string &src, const std::string &dst, const Json &row,
              const std::string &relation) {
        auto a = ids.find(src), b = ids.find(dst);
        if (a == ids.end() || b == ids.end()) {
            ++dropped;
            return;
        }
        Json attributes;
        for (const auto *key : {"relation_type", "confidence_score", "weight", "navigation_only",
                                "factual_validation", "record_id"}) {
            if (auto it = row.find(key); it != row.end())
                attributes[key] = *it;
        }
        edges.push_back({a->second, b->second, relation, field(row, "confidence"),
                         field(row, "source_file"), field(row, "source_location"),
                         std::move(attributes)});
    }
    void finish(bool detect) {
        adjacent.resize(nodes.size());
        degree.resize(nodes.size());
        for (Index i = 0; i < edges.size(); ++i) {
            const auto &e = edges[i];
            adjacent[e.a].push_back({e.b, i});
            if (e.b != e.a)
                adjacent[e.b].push_back({e.a, i});
        }
        for (Index i = 0; i < nodes.size(); ++i) {
            auto &row = adjacent[i];
            std::sort(row.begin(), row.end(), [](auto a, auto b) {
                return a.node == b.node ? a.edge < b.edge : a.node < b.node;
            });
            Index previous = missing;
            for (auto item : row)
                if (item.node != previous) {
                    ++degree[i];
                    previous = item.node;
                }
        }
        if (detect)
            detectGroups();
        std::map<std::string, Group> counts;
        for (const auto &n : nodes) {
            if (n.community.empty())
                continue;
            auto &g = counts[n.community];
            g.id = n.community;
            if (g.label.empty() || (g.label == g.id && !n.communityLabel.empty()))
                g.label = n.communityLabel.empty() ? g.id : n.communityLabel;
            ++g.count;
        }
        for (auto &[key, g] : counts)
            groups.push_back(std::move(g));
        std::sort(groups.begin(), groups.end(), [](const auto &a, const auto &b) {
            return a.count == b.count ? a.id < b.id : a.count > b.count;
        });
    }
    void detectGroups() {
        // Deterministic label propagation over unique undirected neighbors.
        std::vector<Index> label(nodes.size()), order(nodes.size());
        std::iota(label.begin(), label.end(), 0);
        std::iota(order.begin(), order.end(), 0);
        std::sort(order.begin(), order.end(),
                  [&](auto a, auto b) { return nodes[a].id < nodes[b].id; });
        for (int pass = 0; pass < 24; ++pass) {
            bool changed = false;
            for (auto i : order) {
                if (adjacent[i].empty())
                    continue;
                std::map<Index, size_t> votes;
                Index prev = missing;
                for (auto nb : adjacent[i])
                    if (nb.node != prev) {
                        ++votes[label[nb.node]];
                        prev = nb.node;
                    }
                auto best = label[i];
                size_t score = votes[best];
                for (auto [candidate, count] : votes) {
                    if (count > score ||
                        (count == score && best != label[i] && nodes[candidate].id < nodes[best].id)) {
                        best = candidate;
                        score = count;
                    }
                }
                if (best != label[i]) {
                    label[i] = best;
                    changed = true;
                }
            }
            if (!changed)
                break;
        }
        std::unordered_map<Index, Index> hubs;
        for (auto i : order)
            if (degree[i]) {
                auto [it, added] = hubs.try_emplace(label[i], i);
                if (!added && degree[i] > degree[it->second])
                    it->second = i;
            }
        for (auto i : order) {
            if (!degree[i]) {
                nodes[i].community = "isolated";
                nodes[i].communityLabel = "Unlinked notes";
                continue;
            }
            const auto &hub = nodes[hubs.at(label[i])];
            nodes[i].community = "cluster:" + hub.id;
            nodes[i].communityLabel = hub.label;
        }
    }
};
Node readNode(const fs::path &root, const Json &r, bool notes) {
    Node n;
    n.id = field(r, "id");
    n.label = field(r, "label", field(r, "name", n.id));
    n.path = notePath(root, notes ? n.id : field(r, "source_file", field(r, "path")));
    n.kind = field(r, "node_kind", field(r, "kind", field(r, "file_type", notes ? "note" : "node")));
    n.community = field(r, "community");
    n.communityLabel = field(r, "community_name", n.community);
    n.description = field(r, "description");
    n.location = field(r, "source_location");
    return n;
}
struct Pending {
    std::string a, b, relation;
    Json details;
};
void addLink(Network &graph, const Json &row) {
    graph.link(field(row, "source"), field(row, "target"), row,
               field(row, "relation", field(row, "relation_type", "links to")));
}

using graph_io::Reader;

struct Pin {
    HANDLE h{INVALID_HANDLE_VALUE};
    explicit Pin(const fs::path &path, bool directory, bool allowReplacement=false) {
        h = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES,
                        FILE_SHARE_READ | (directory ? FILE_SHARE_WRITE : 0) | (allowReplacement ? FILE_SHARE_DELETE : 0), nullptr, OPEN_EXISTING,
                        FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0),
                        nullptr);
        if (h == INVALID_HANDLE_VALUE)
            throw std::runtime_error("Graph path is unavailable or in use: " + utf8(path.filename()));
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(h, &info) ||
            storage::onHandle(h,info.dwFileAttributes)!=storage::Availability::local ||
            bool(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != directory) {
            CloseHandle(h);
            h = INVALID_HANDLE_VALUE;
            throw std::runtime_error(
                "Graph inputs and exports require ordinary vault files and folders.");
        }
    }
    Pin(Pin &&o) noexcept : h(o.h) {
        o.h = INVALID_HANDLE_VALUE;
    }
    Pin(const Pin &) = delete;
    ~Pin() {
        if (h != INVALID_HANDLE_VALUE)
            CloseHandle(h);
    }
};
using Pins = std::vector<Pin>;
void pinFolders(Pins &locks, const fs::path &root, const fs::path &rel, bool create) {
    locks.emplace_back(root, true);
    auto path = root;
    for (const auto &part : rel) {
        path /= part;
        if (create && !CreateDirectoryW(path.c_str(), nullptr) &&
            GetLastError() != ERROR_ALREADY_EXISTS)
            throw std::runtime_error("Cannot create the graph export folder.");
        locks.emplace_back(path, true);
    }
}
fs::path graphFile(const std::string &source) {
    if (source == "concepts")
        return fs::path(".ia-brain") / "concepts" / "graphify-out" / "graph.json";
    if (source == "code")
        return fs::path(".ia-brain") / "code-index" / "graphify-out" / "graph.json";
    return fs::path("graphify-out") / (source == "atlas" ? "atlas.json" : "graph.json");
}
bool available(const fs::path &root, const std::string &source) {
    try {
        auto rel = graphFile(source);
        Pins locks;
        pinFolders(locks, root, rel.parent_path(), false);
        locks.emplace_back(root / rel, false);
        return true;
    } catch (const std::exception &) {
        return false;
    }
}
struct Stamp {
    fs::file_time_type time{};
    uintmax_t size{};
    bool operator==(const Stamp &) const = default;
};
Stamp stamp(const fs::path &path) {
    auto size = fs::file_size(path);
    if (size > fileLimit)
        throw std::runtime_error("This graph exceeds the 512 MiB import limit.");
    return {fs::last_write_time(path), size};
}
void parseFile(const fs::path &path, Reader &reader) {
    std::ifstream stream(path, std::ios::binary);
    if (!stream)
        throw std::runtime_error("Could not open the graph file.");
    if (!Json::sax_parse(stream, &reader))
        throw std::runtime_error("Could not parse the graph file.");
    if (stream.bad())
        throw std::runtime_error("Could not finish reading the graph file.");
}
Network loadGraph(const fs::path &root, const fs::path &path) {
    Network g;
    std::vector<Json> pending;
    Reader reader(false, [&](const auto &section, const auto &, const Json &row) {
        if (section == "nodes")
            g.insert(readNode(root, row, false));
        else if (g.ids.count(field(row, "source")) && g.ids.count(field(row, "target")))
            addLink(g, row);
        else
            pending.push_back(row);
    });
    parseFile(path, reader);
    if (!reader.seen.count("nodes") || (!reader.seen.count("links") && !reader.seen.count("edges")))
        throw std::runtime_error(
            "Expected Graphify node-link JSON with nodes and links (or edges) arrays.");
    g.directed = reader.flags.value("directed", false);
    g.multigraph = reader.flags.value("multigraph", false);
    for (const auto &r : pending)
        addLink(g, r);
    if (g.duplicateIds)
        throw std::runtime_error("The Graphify file contains duplicate node identifiers.");
    bool hasGroups =
        std::any_of(g.nodes.begin(), g.nodes.end(), [](const auto &n) { return !n.community.empty(); });
    g.finish(!hasGroups);
    return g;
}
Network loadAtlas(const fs::path &root, const fs::path &path, const Network *reference) {
    Network g;
    std::vector<Pending> links;
    std::vector<std::pair<std::string, Json>> assignments;
    Reader reader(true, [&](const auto &section, const std::string &aid, const Json &row) {
        if (section == "assignments") {
            assignments.emplace_back(aid, row);
            return;
        }
        if (section == "bridges" || section == "level_bridges") {
            links.push_back({field(row, "a"), field(row, "b"), "atlas bridge", Json::object()});
            return;
        }
        Node n = readNode(root, row, false);
        n.atlasBranch = true;
        if (section == "root")
            n.kind = "root";
        else
            n.kind = field(row, "kind", section == "areas" ? "area" : "group");
        n.community = section == "root" ? "" : (section == "areas" ? n.id : field(row, "area"));
        n.communityLabel.clear();
        const auto parent = field(row, "parent");
        if (!parent.empty())
            links.push_back({parent, n.id, "contains", Json::object()});
        g.insert(std::move(n));
    });
    parseFile(path, reader);
    if (!reader.seen.count("root") || (!reader.seen.count("areas") && !reader.seen.count("groups")))
        throw std::runtime_error("Expected an Atlas root and an areas or groups array.");
    for (const auto &[id, r] : assignments) {
        Node n;
        if (reference && reference->ids.count(id))
            n = reference->nodes[reference->ids.at(id)];
        else {
            n.id = id;
            n.label = field(r, "label", id);
            n.path = notePath(root, field(r, "path"));
            n.kind = "note";
        }
        n.community = field(r, "area");
        n.communityLabel.clear();
        std::string parent;
        for (const char *key : {"leaf", "micro", "sub", "community", "area"}) {
            auto candidate = field(r, key);
            if (!candidate.empty() && g.ids.count(candidate)) {
                parent = candidate;
                break;
            }
        }
        if (!parent.empty() && parent != id)
            links.push_back({parent, id, "contains", Json::object()});
        g.insert(std::move(n));
    }
    for (auto &n : g.nodes) {
        auto area = g.ids.find(n.community);
        if (area != g.ids.end())
            n.communityLabel = g.nodes[area->second].label;
    }
    // The curated atlas can list the same bridge at two hierarchy levels.
    std::unordered_set<std::string> seen;
    for (const auto &link : links) {
        std::string key = link.a + '\0' + link.b + '\0' + link.relation;
        if (seen.insert(key).second)
            g.link(link.a, link.b, link.details, link.relation);
    }
    g.directed = true;
    g.multigraph = true;
    g.finish(false);
    return g;
}
struct Entry {
    Stamp first, second;
    bool hasReference{};
    std::shared_ptr<const Network> graph;
    std::string noteSnapshot;
};
struct Cache {
    std::mutex mutex;
    fs::path root;
    std::map<std::string, Entry> sources;
};
Cache &cache() {
    static Cache cache;
    return cache;
}

std::shared_ptr<const Network> getImported(Cache &data, const fs::path &root,
                                           const std::string &source) {
    auto rel = graphFile(source);
    Pins pins;
    pinFolders(pins, root, rel.parent_path(), false);
    pins.emplace_back(root / rel, false);
    auto first = stamp(root / rel);
    bool withReference = source == "atlas" && available(root, "graphify");
    Stamp second{};
    if (withReference)
        second = stamp(root / graphFile("graphify"));
    auto &e = data.sources[source];
    if (e.graph && e.first == first && e.second == second && e.hasReference == withReference)
        return e.graph;
    std::shared_ptr<const Network> g;
    if (source == "atlas") {
        auto ref = withReference ? getImported(data, root, "graphify") : nullptr;
        g = std::make_shared<Network>(loadAtlas(root, root / rel, ref.get()));
    } else
        g = std::make_shared<Network>(loadGraph(root, root / rel));
    e = {first, second, withReference, g, {}};
    return g;
}
std::shared_ptr<const Network> network(const fs::path &root, const std::string &source) {
    if (source != "notes" && source != "graphify" && source != "atlas" && source != "code" && source != "concepts")
        throw std::runtime_error("Unknown graph source.");
    auto &data = cache();
    std::lock_guard lock(data.mutex);
    if (data.root != root) {
        data.sources.clear();
        data.root = root;
    }
    if (source != "notes")
        return getImported(data, root, source);
    auto snapshot = vault_request(root, "graph", "{}");
    auto &e = data.sources[source];
    if (e.graph && e.noteSnapshot == snapshot)
        return e.graph;
    auto raw = Json::parse(snapshot);
    Network g;
    for (const auto &r : raw.at("nodes"))
        g.insert(readNode(root, r, true));
    for (const auto &r : raw.at("edges"))
        addLink(g, r);
    g.finish(true);
    e.graph = std::make_shared<Network>(std::move(g));
    e.noteSnapshot = std::move(snapshot);
    return e.graph;
}

Json nodeJson(const Network &g, Index i, bool detail = false) {
    const auto &n = g.nodes[i];
    Json item = {{"id", n.id},     {"label", n.label},         {"path", n.path},
                 {"kind", n.kind}, {"community", n.community}, {"degree", g.degree[i]}};
    if (detail) {
        item["description"] = n.description;
        item["sourceLocation"] = n.location;
        item["communityLabel"] = n.communityLabel;
    }
    return item;
}
Json edgeJson(const Network &g, Index i) {
    const auto &e = g.edges[i];
    Json j = {{"source", g.nodes[e.a].id},
              {"target", g.nodes[e.b].id},
              {"relation", e.relation},
              {"confidence", e.confidence}};
    if (!e.sourceFile.empty())
        j["source_file"] = e.sourceFile;
    if (!e.location.empty())
        j["source_location"] = e.location;
    if (!e.attributes.is_null())
        j.update(e.attributes);
    return j;
}
enum class Direction { Both, Out, In };
Direction direction(const Json &p) {
    const auto d = p.value("direction", std::string("both"));
    if (d == "both")
        return Direction::Both;
    if (d == "out")
        return Direction::Out;
    if (d == "in")
        return Direction::In;
    throw std::runtime_error("Direction must be both, out, or in.");
}
bool allowed(const Network &g, Index at, Index edge, Direction d) {
    if (d == Direction::Both || !g.directed)
        return true;
    return d == Direction::Out ? g.edges[edge].a == at : g.edges[edge].b == at;
}
Index lookup(const Network &g, const Json &p, const char *key) {
    auto it = g.ids.find(p.at(key).get<std::string>());
    if (it == g.ids.end())
        throw std::runtime_error(
            "This graph node could not be found. Refresh the graph and try again.");
    return it->second;
}
Json view(const Network &g, const std::string &source, const std::vector<Index> &selected, size_t limit,
          std::optional<Index> center = {}) {
    Json nodes = Json::array(), edges = Json::array(), groups = Json::array();
    std::vector<bool> visible(g.nodes.size());
    size_t count = std::min(limit, selected.size());
    for (size_t i = 0; i < count; ++i) {
        visible[selected[i]] = true;
        nodes.push_back(nodeJson(g, selected[i]));
    }
    size_t visibleEdges{};
    constexpr size_t displayEdgeLimit = 10000;
    for (Index i = 0; i < g.edges.size(); ++i) {
        const auto &e = g.edges[i];
        if (visible[e.a] && visible[e.b]) {
            if (visibleEdges < displayEdgeLimit)
                edges.push_back(edgeJson(g, i));
            ++visibleEdges;
        }
    }
    for (const auto &c : g.groups)
        groups.push_back({{"id", c.id}, {"label", c.label}, {"count", c.count}});
    Json result = {{"source", source},
                   {"totalNodes", g.nodes.size()},
                   {"totalEdges", g.edges.size()},
                   {"matched", selected.size()},
                   {"shown", count},
                   {"truncated", count < selected.size()},
                   {"visibleEdges", visibleEdges},
                   {"edgesTruncated", visibleEdges > edges.size()},
                   {"discardedRecords", g.dropped},
                   {"directed", g.directed},
                   {"nodes", std::move(nodes)},
                   {"edges", std::move(edges)},
                   {"communities", std::move(groups)}};
    if (center)
        result["center"] = g.nodes[*center].id;
    return result;
}
std::vector<Index> matched(const Network &g, const Json &p) {
    const auto query = folded(p.value("query", std::string{}));
    const auto group = p.value("community", std::string{});
    std::vector<Index> result;
    for (Index i = 0; i < g.nodes.size(); ++i) {
        const auto &n = g.nodes[i];
        if (!group.empty() && n.community != group)
            continue;
        if (query.empty() || n.searchKey.find(query) != std::string::npos)
            result.push_back(i);
    }
    const auto exactLabel = query + "\n";
    std::sort(result.begin(), result.end(), [&](Index a, Index b) {
        if (!query.empty()) {
            bool exactA = g.nodes[a].searchKey.starts_with(exactLabel),
                 exactB = g.nodes[b].searchKey.starts_with(exactLabel);
            if (exactA != exactB)
                return exactA;
        }
        if (g.degree[a] != g.degree[b])
            return g.degree[a] > g.degree[b];
        return g.nodes[a].id < g.nodes[b].id;
    });
    return result;
}
struct Walk {
    std::vector<Index> nodes, previous, via;
};
Walk walk(const Network &g, Index start, Direction d, size_t depth, Index stop = missing) {
    Walk w;
    w.previous.resize(g.nodes.size(), missing);
    w.via.resize(g.nodes.size(), missing);
    w.previous[start] = start;
    w.nodes.push_back(start);
    size_t first = 0, end = 1;
    for (size_t level = 0;
         level < depth && first < end && (stop == missing || w.previous[stop] == missing); ++level) {
        for (size_t i = first; i < end; ++i) {
            auto at = w.nodes[i];
            for (auto it : g.adjacent[at])
                if (w.previous[it.node] == missing && allowed(g, at, it.edge, d)) {
                    w.previous[it.node] = at;
                    w.via[it.node] = it.edge;
                    w.nodes.push_back(it.node);
                }
        }
        first = end;
        end = w.nodes.size();
    }
    return w;
}
Json pathResult(const Network &g, const Json &p) {
    auto from = lookup(g, p, "from"), to = lookup(g, p, "to");
    auto w = walk(g, from, direction(p), g.nodes.size(), to);
    Json nodes = Json::array(), edges = Json::array();
    if (w.previous[to] != missing) {
        std::vector<Index> order{to};
        while (order.back() != from)
            order.push_back(w.previous[order.back()]);
        std::reverse(order.begin(), order.end());
        for (auto i : order) {
            nodes.push_back(nodeJson(g, i));
            if (i != from)
                edges.push_back(edgeJson(g, w.via[i]));
        }
    }
    return {{"found", !nodes.empty()}, {"path", std::move(nodes)}, {"edges", std::move(edges)}};
}
Json detailResult(const Network &g, const Json &p, size_t limit) {
    auto at = lookup(g, p, "id");
    Json neighbors = Json::array(), relations = Json::array();
    auto d = direction(p);
    size_t total = 0, totalRelations = 0;
    Index prev = missing;
    for (auto n : g.adjacent[at]) {
        if (!allowed(g, at, n.edge, d))
            continue;
        if (n.node != prev) {
            prev = n.node;
            ++total;
            if (neighbors.size() < limit)
                neighbors.push_back(nodeJson(g, n.node));
        }
        ++totalRelations;
        if (relations.size() < limit)
            relations.push_back(edgeJson(g, n.edge));
    }
    return {
        {"node", nodeJson(g, at, true)},     {"neighbors", std::move(neighbors)},
        {"relations", std::move(relations)}, {"totalNeighbors", total},
        {"totalRelations", totalRelations},  {"truncated", total > limit || totalRelations > limit}};
}

Json citation(const Network &g, Index node, Index edge = missing) {
    Json c = {{"path", g.nodes[node].path}, {"location", g.nodes[node].location}};
    if (edge == missing)
        return c;
    const auto &e = g.edges[edge];
    c["edge"] = edgeJson(g, edge);
    if (!e.sourceFile.empty()) {
        c["path"] = e.sourceFile;
        c["location"] = e.location;
    } else if (!g.nodes[e.a].path.empty()) {
        c["path"] = g.nodes[e.a].path;
        c["location"] = g.nodes[e.a].location;
    }
    return c;
}
struct QueryHit {
    Index node, seed, edge;
    int score;
};
Json queryResult(const Network &g, const Json &p, size_t limit) {
    auto query = folded(p.value("query", std::string{}));
    std::istringstream input(query);
    std::vector<std::string> terms;
    for (std::string token; terms.size() < 24 && input >> token;) {
        if (std::find(terms.begin(), terms.end(), token) == terms.end())
            terms.push_back(std::move(token));
    }
    if (terms.empty())
        throw std::runtime_error("Enter at least one search term.");
    std::vector<QueryHit> seeds;
    for (Index i = 0; i < g.nodes.size(); ++i) {
        const auto &n = g.nodes[i];
        int count = 0;
        for (const auto &term : terms)
            if (n.searchKey.find(term) != std::string::npos)
                ++count;
        if (!count)
            continue;
        int score = 100 + 50 * count / static_cast<int>(terms.size());
        if (n.searchKey.find(query) != std::string::npos)
            score += 20;
        if (n.searchKey.starts_with(query + "\n"))
            score += 40;
        seeds.push_back({i, i, missing, score});
    }
    auto byScore = [&](const QueryHit &a, const QueryHit &b) {
        if (a.score != b.score)
            return a.score > b.score;
        if (g.degree[a.node] != g.degree[b.node])
            return g.degree[a.node] > g.degree[b.node];
        return g.nodes[a.node].id < g.nodes[b.node].id;
    };
    std::sort(seeds.begin(), seeds.end(), byScore);
    const size_t matched = seeds.size();
    seeds.resize(std::min({matched, static_cast<size_t>(6), limit}));
    std::vector<QueryHit> hits = seeds;
    std::vector<bool> seen(g.nodes.size());
    for (auto s : seeds)
        seen[s.node] = true;
    for (size_t rank = 0; rank < seeds.size(); ++rank) {
        const auto seed = seeds[rank].node;
        for (auto neighbor : g.adjacent[seed]) {
            if (seen[neighbor.node])
                continue;
            seen[neighbor.node] = true;
            hits.push_back({neighbor.node, seed, neighbor.edge, 80 - static_cast<int>(rank) * 5});
        }
    }
    std::sort(hits.begin(), hits.end(), byScore);
    Json results = Json::array();
    for (auto hit : hits) {
        if (results.size() == limit)
            break;
        results.push_back({{"node", nodeJson(g, hit.node)},
                           {"score", hit.score},
                           {"reason", hit.edge == missing ? "match" : "connection"},
                           {"seed", g.nodes[hit.seed].id},
                           {"citation", citation(g, hit.node, hit.edge)}});
    }
    return {{"results", std::move(results)},
            {"matchedSeeds", matched},
            {"usedSeeds", seeds.size()},
            {"totalCandidates", hits.size()},
            {"truncated", hits.size() > limit || matched > seeds.size()}};
}
Json affectedResult(const Network &g, const Json &p, size_t limit) {
    const auto start = lookup(g, p, "id");
    const auto depth = static_cast<size_t>(std::clamp(p.value("depth", 4), 1, 16));
    const auto w = walk(g, start, Direction::In, depth);
    std::vector<size_t> distances(g.nodes.size());
    Json rows = Json::array();
    for (size_t i = 1; i < w.nodes.size() && rows.size() < limit; ++i) {
        const auto id = w.nodes[i], previous = w.previous[id];
        distances[id] = distances[previous] + 1;
        rows.push_back({{"node", nodeJson(g, id)},
                        {"distance", distances[id]},
                        {"via", g.nodes[previous].id},
                        {"citation", citation(g, id, w.via[id])}});
    }
    return {{"start", nodeJson(g, start)}, {"directed", g.directed},
            {"results", std::move(rows)},  {"depth", depth},
            {"total", w.nodes.size() - 1}, {"truncated", w.nodes.size() - 1 > limit}};
}
Json hubsResult(const Network &g, const Json &p, size_t limit) {
    auto ids = matched(g, {{"community", p.value("community", std::string{})}});
    Json rows = Json::array();
    for (auto id : ids) {
        if (rows.size() >= limit)
            break;
        rows.push_back({{"node", nodeJson(g, id)}, {"citation", citation(g, id)}});
    }
    return {{"results", std::move(rows)},   {"totalNodes", g.nodes.size()},
            {"totalEdges", g.edges.size()}, {"communities", g.groups.size()},
            {"directed", g.directed},       {"discardedRecords", g.dropped}};
}
class ExportFile {
    fs::path temp_, target_;
    HANDLE handle_{INVALID_HANDLE_VALUE};
    bool published_{};

  public:
    ExportFile(const fs::path &dir, const std::string &source) {
        static std::atomic<uint64_t> serial{};
        const auto ticks = std::chrono::duration_cast<std::chrono::milliseconds>(
                               std::chrono::system_clock::now().time_since_epoch())
                               .count();
        for (unsigned retry = 0; retry < 30; ++retry) {
            auto name = source + "-" + std::to_string(ticks) + "-" +
                        std::to_string(GetCurrentProcessId()) + "-" + std::to_string(++serial);
            target_ = dir / (name + ".json");
            temp_ = dir / (name + ".tmp");
            handle_ = CreateFileW(temp_.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                                  FILE_ATTRIBUTE_NORMAL, nullptr);
            if (handle_ != INVALID_HANDLE_VALUE)
                return;
            if (GetLastError() != ERROR_FILE_EXISTS)
                break;
        }
        throw std::runtime_error("Could not create a new graph export.");
    }
    ~ExportFile() {
        if (handle_ != INVALID_HANDLE_VALUE)
            CloseHandle(handle_);
        if (!published_)
            DeleteFileW(temp_.c_str());
    }
    ExportFile(const ExportFile &) = delete;
    void write(std::string_view text) {
        while (!text.empty()) {
            DWORD len = static_cast<DWORD>(std::min<size_t>(text.size(), 1024 * 1024)), done{};
            if (!WriteFile(handle_, text.data(), len, &done, nullptr) || !done)
                throw std::runtime_error("Could not write the graph export.");
            text.remove_prefix(done);
        }
    }
    fs::path finish() {
        if (!FlushFileBuffers(handle_))
            throw std::runtime_error("Could not flush the graph export.");
        CloseHandle(handle_);
        handle_ = INVALID_HANDLE_VALUE;
        if (!MoveFileExW(temp_.c_str(), target_.c_str(), MOVEFILE_WRITE_THROUGH))
            throw std::runtime_error(
                "Could not publish the graph export. Existing files were preserved.");
        published_ = true;
        return target_;
    }
};
Json exportGraph(const fs::path &root, const std::string &source) {
    bool raw = source == "graphify" || source == "code" || source == "concepts";
    Pins input;
    if (raw) {
        auto rel = graphFile(source);
        pinFolders(input, root, rel.parent_path(), false);
        input.emplace_back(root / rel, false);
    }
    auto data = network(root, source);
    Pins output;
    auto folder = fs::path(".ia-brain") / "exports";
    pinFolders(output, root, folder, true);
    ExportFile file(root / folder, source);
    if (raw) {
        std::ifstream in(root / graphFile(source), std::ios::binary);
        if (!in)
            throw std::runtime_error("Could not read the graph for export.");
        std::array<char, 65536> buffer{};
        while (in.read(buffer.data(), buffer.size()) || in.gcount())
            file.write({buffer.data(), static_cast<size_t>(in.gcount())});
        if (!in.eof() || in.bad())
            throw std::runtime_error("Graph export was interrupted while reading.");
    } else {
        file.write("{\"directed\":");
        file.write(data->directed ? "true" : "false");
        file.write(",\"multigraph\":");
        file.write(data->multigraph ? "true" : "false");
        file.write(",\"graph\":{\"producer\":\"IA Brain V1\",\"source\":");
        file.write(Json(source).dump());
        file.write("},\"nodes\":[\n");
        for (Index i = 0; i < data->nodes.size(); ++i) {
            const auto &n = data->nodes[i];
            Json j = {{"id", n.id},
                      {"label", n.label},
                      {"node_kind", n.kind},
                      {"source_file", n.path},
                      {"source_location", n.location},
                      {"community", n.community},
                      {"community_name", n.communityLabel}};
            if (!n.description.empty())
                j["description"] = n.description;
            if (i)
                file.write(",\n");
            file.write(j.dump());
        }
        file.write("],\"links\":[\n");
        for (Index i = 0; i < data->edges.size(); ++i) {
            if (i)
                file.write(",\n");
            file.write(edgeJson(*data, i).dump());
        }
        file.write("]}\n");
    }
    return {
        {"path", utf8(file.finish())}, {"nodes", data->nodes.size()}, {"edges", data->edges.size()}};
}
std::string atlasRevision(const fs::path& path) {
    auto s=stamp(path);
    return std::to_string(s.time.time_since_epoch().count())+"-"+std::to_string(s.size);
}

Json atlasIndex(const fs::path& root) {
    auto rel=graphFile("atlas");
    Pins pins;
    pinFolders(pins,root,rel.parent_path(),false);
    pins.emplace_back(root/rel,false);
    const auto g=network(root,"atlas");
    Json nodes=Json::array(), edges=Json::array();
    const bool curated=curated_vault(root);
    std::vector<bool> included(g->nodes.size());
    for(Index i=0;i<g->nodes.size();++i) {
        const auto& n=g->nodes[i];
        auto path=fs::u8path(n.path);
        if(curated && protected_topic_path(path.wstring()))continue;
        included[i]=true;
        nodes.push_back({n.id,n.label,n.path,n.kind,n.atlasBranch});
    }
    for(const auto& e:g->edges)
        if(included[e.a]&&included[e.b]&&e.relation=="contains")
            edges.push_back({g->nodes[e.a].id,g->nodes[e.b].id});
    Json positions=Json::object();
    auto posRel=rel.parent_path()/L"app"/L"positions.json";
    if(fs::is_regular_file(root/posRel)){
        try {
            Pins pp;pinFolders(pp,root,posRel.parent_path(),false);pp.emplace_back(root/posRel,false);
            if(fs::file_size(root/posRel)<=32*1024*1024){
                std::ifstream in(root/posRel,std::ios::binary);const auto saved=Json::parse(in);
                for(const auto& n:nodes){const auto it=saved.find(n[0].get<std::string>());
                    if(it!=saved.end()&&it->is_array()&&it->size()>=2&&it->at(0).is_number()&&it->at(1).is_number())
                        positions[n[0].get<std::string>()]={it->at(0),it->at(1)};
                }
            }
        } catch(const std::exception&){ /* The hierarchy remains available with an unreadable layout. */ }
    }
    return {{"nodes",std::move(nodes)},{"hierarchy",std::move(edges)},{"positions",std::move(positions)},{"revision",atlasRevision(root/rel)}};
}

Json assignAtlas(const fs::path& root,const Json& p) {
    const auto rel=graphFile("atlas"),file=root/rel;
    const auto path=notePath(root,field(p,"path"));
    if(path.empty()||folded(path).ends_with(".md")==false)
        throw std::runtime_error("Select an existing Markdown note.");
    auto note=Json::parse(vault_request(root,"read",Json{{"path",path}}.dump()));
    const auto canonical=field(note,"path");
    if(canonical.empty())throw std::runtime_error("The selected note no longer exists.");
    Pins pins;
    pinFolders(pins,root,rel.parent_path(),false);
    auto archive=fs::path(L".ia-brain")/L"atlas-history";
    pinFolders(pins,root,archive,true);
    auto lockFile=root/archive/L"edit.lock";
    HANDLE lock=CreateFileW(lockFile.c_str(),GENERIC_WRITE|DELETE,0,nullptr,CREATE_NEW,FILE_ATTRIBUTE_TEMPORARY|FILE_FLAG_DELETE_ON_CLOSE,nullptr);
    if(lock==INVALID_HANDLE_VALUE)throw std::runtime_error("Another Atlas edit is active. Reopen the Atlas and try again.");
    struct Close { HANDLE h; ~Close(){CloseHandle(h);} } close{lock};
    pins.emplace_back(file,false,true);
    if(atlasRevision(file)!=field(p,"revision"))throw std::runtime_error("The Atlas changed. Reopen it before assigning a note.");
    const auto g=network(root,"atlas");
    const auto parent=field(p,"parent");
    if(!g->ids.count(parent)||!g->nodes[g->ids.at(parent)].atlasBranch||g->nodes[g->ids.at(parent)].kind=="root")
        throw std::runtime_error("Select an area or a group for this note.");
    auto parentOf=[&](Index i)->std::optional<Index>{
        for(const auto& nb:g->adjacent[i]){const auto& e=g->edges[nb.edge];if(e.relation=="contains"&&e.b==i)return e.a;}
        return {};
    };
    std::string id;
    auto matching=[&](const Network& graph) {
        for(const auto& n:graph.nodes)if(!n.path.empty()&&folded(n.path)==folded(canonical)){
            if(n.atlasBranch)throw std::runtime_error("This note defines an Atlas branch and cannot be reassigned.");
            if(!id.empty()&&id!=n.id)throw std::runtime_error("Multiple graph records use this note. Resolve their identity before assigning it.");
            id=n.id;
        }
    };
    matching(*g);
    if(id.empty()&&available(root,"graphify"))matching(*network(root,"graphify"));
    if(id.empty())id="ia-brain-note:"+canonical;
    Json doc;
    {std::ifstream in(file,std::ios::binary);doc=Json::parse(in);}
    auto& assignments=doc["assignments"];
    if(assignments.is_null())assignments=Json::object();
    if(!assignments.is_object())throw std::runtime_error("This Atlas has an unsupported assignment format.");
    auto& assignment=assignments[id];
    if(assignment.is_null())assignment=Json::object();
    if(!assignment.is_object())throw std::runtime_error("This note has an unsupported assignment format.");
    for(auto key:{"area","community","sub","micro","leaf"})assignment.erase(key);
    assignment["leaf"]=parent;assignment["path"]=canonical;assignment["label"]=field(note,"title",canonical);
    std::unordered_set<Index> visited;
    std::optional<Index> pos=g->ids.at(parent);
    while(pos && visited.insert(*pos).second) {
        const auto& n=g->nodes[*pos];
        if(n.kind=="area"||n.kind=="community"||n.kind=="micro"||n.kind=="sub")assignment[n.kind]=n.id;
        else if(n.kind=="subcommunity")assignment["sub"]=n.id;
        pos=parentOf(*pos);
    }
    static std::atomic_uint64_t seq{};
    const auto tag=std::to_wstring(std::chrono::system_clock::now().time_since_epoch().count())+L"-"+std::to_wstring(GetCurrentProcessId())+L"-"+std::to_wstring(++seq);
    const auto backup=root/archive/(L"atlas-"+tag+L".json");
    const auto temp=root/archive/(L"pending-"+tag+L".json");
    auto bytes=doc.dump(2)+"\n";
    HANDLE out=CreateFileW(temp.c_str(),GENERIC_WRITE,0,nullptr,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,nullptr);
    if(out==INVALID_HANDLE_VALUE)throw std::runtime_error("Could not stage the Atlas assignment.");
    DWORD wrote=0;bool ok=bytes.size()<=MAXDWORD&&WriteFile(out,bytes.data(),static_cast<DWORD>(bytes.size()),&wrote,nullptr)&&wrote==bytes.size()&&FlushFileBuffers(out);
    CloseHandle(out);
    if(!ok||atlasRevision(file)!=field(p,"revision")||!ReplaceFileW(file.c_str(),temp.c_str(),backup.c_str(),0,nullptr,nullptr)){
        DeleteFileW(temp.c_str());throw std::runtime_error("The Atlas update could not be committed. Reopen it and check its current revision.");
    }
    return {{"id",id},{"path",canonical},{"backup",utf8(backup.lexically_relative(root))}};
}
} // namespace

std::string graphify_request(const fs::path &folder, const std::string &command,
                             const std::string &payload_json) {
    auto root = fs::canonical(storage::localFolder(folder));
    auto p = Json::parse(payload_json.empty() ? "{}" : payload_json);
    if (!p.is_object())
        throw std::runtime_error("Graph commands require an object.");
    if(command=="graph.atlasIndex")return atlasIndex(root).dump();
    if(command=="graph.atlasAssign")return assignAtlas(root,p).dump();
    if (command == "graph.sources") {
        Json sources = Json::array();
        for (auto [id, label] : {std::pair{"notes", "Note links"},
                                 {"graphify", "Graphify"},
                                 {"atlas", "Knowledge Atlas"},
                                 {"code", "Code graph"}, {"concepts","Concept graph"}}) {
            sources.push_back({{"id", id},
                               {"label", label},
                               {"available", std::string_view(id) == "notes" || available(root, id)}});
        }
        return Json{{"sources", std::move(sources)}}.dump();
    }
    const auto source = p.value("source", std::string("notes"));
    if (command == "graph.export")
        return exportGraph(root, source).dump();
    auto g = network(root, source);
    size_t limit = static_cast<size_t>(std::clamp(p.value("limit", 200), 1, 2000));
    if (command == "graph.view")
        return view(*g, source, matched(*g, p), limit).dump();
    if (command == "graph.neighbors") {
        auto center = lookup(*g, p, "id");
        auto depth = static_cast<size_t>(std::clamp(p.value("depth", 1), 0, 8));
        return view(*g, source, walk(*g, center, direction(p), depth).nodes, limit, center).dump();
    }
    if (command == "graph.path")
        return pathResult(*g, p).dump();
    if (command == "graph.detail")
        return detailResult(*g, p, limit).dump();
    if (command == "graph.explain") {
        auto detail = detailResult(*g, p, limit);
        detail["citation"] = citation(*g, lookup(*g, p, "id"));
        return detail.dump();
    }
    if (command == "graph.query")
        return queryResult(*g, p, limit).dump();
    if (command == "graph.affected")
        return affectedResult(*g, p, limit).dump();
    if (command == "graph.hubs" || command == "graph.report")
        return hubsResult(*g, p, limit).dump();
    throw std::runtime_error("Unknown graph command.");
}
} // namespace brain
