#include "native_atlas_model.hpp"
#include "graph_reader.hpp"
#ifdef _WIN32
#include "cloud_files.hpp"
#else
#include "posix_storage.hpp"
#include <clocale>
#include <cwctype>
#endif
#include <algorithm>
#include <array>
#include <cmath>
#include <fstream>
#include <limits>
#include <map>
#include <numbers>
#include <unordered_map>
#include <unordered_set>

namespace native_atlas {
namespace {
namespace fs = std::filesystem;
using Json = nlohmann::json;
using StrMap = std::unordered_map<std::string, std::string>;
constexpr auto tau = 2.0 * std::numbers::pi;
constexpr auto golden = std::numbers::pi * (3.0 - 2.23606797749979);

std::string lower(std::string s) {
#ifdef _WIN32
    if (!s.empty() && std::any_of(s.begin(), s.end(), [](unsigned char c) { return c >= 128; })) {
        auto wide = fs::path(std::u8string(s.begin(), s.end())).wstring();
        int length = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, wide.data(),
                                   static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr, 0);
        if (length > 0) {
            std::wstring out(length, L'\0');
            LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, wide.data(), static_cast<int>(wide.size()),
                          out.data(), length, nullptr, nullptr, 0);
            auto bytes = fs::path(out).u8string();
            return {bytes.begin(), bytes.end()};
        }
    }
#else
    if (!s.empty() && std::any_of(s.begin(), s.end(), [](unsigned char c) { return c >= 128; })) {
        // Invariant lowercase for UTF-8 text (matches LCMapStringEx for Latin letters with accents).
        static const bool ready = std::setlocale(LC_CTYPE, "C.UTF-8") != nullptr;
        (void)ready;
        std::string out; out.reserve(s.size());
        for (size_t i = 0; i < s.size();) {
            unsigned char c = s[i]; char32_t cp; int n;
            if (c < 0x80) { cp = c; n = 1; } else if ((c >> 5) == 6) { cp = c & 31; n = 2; } else if ((c >> 4) == 14) { cp = c & 15; n = 3; } else { cp = c & 7; n = 4; }
            if (i + n > s.size()) { out.append(s, i, std::string::npos); break; }
            for (int k = 1; k < n; ++k) cp = (cp << 6) | (static_cast<unsigned char>(s[i + k]) & 63);
            cp = static_cast<char32_t>(std::towlower(static_cast<wint_t>(cp)));
            if (cp < 0x80) out += char(cp);
            else if (cp < 0x800) { out += char(0xC0 | (cp >> 6)); out += char(0x80 | (cp & 63)); }
            else if (cp < 0x10000) { out += char(0xE0 | (cp >> 12)); out += char(0x80 | ((cp >> 6) & 63)); out += char(0x80 | (cp & 63)); }
            else { out += char(0xF0 | (cp >> 18)); out += char(0x80 | ((cp >> 12) & 63)); out += char(0x80 | ((cp >> 6) & 63)); out += char(0x80 | (cp & 63)); }
            i += n;
        }
        return out;
    }
#endif
    for (auto &c : s)
        if (c >= 'A' && c <= 'Z')
            c = static_cast<char>(c + 'a' - 'A');
    return s;
}

std::string field(const Json &row, const char *key, std::string fallback = {}) {
    auto it = row.find(key);
    if (it != row.end() && it->is_string())
        return it->get<std::string>();
    if (it != row.end() && it->is_number())
        return it->dump();
    return fallback;
}

std::string notePath(std::string raw) {
    std::replace(raw.begin(), raw.end(), '\\', '/');
    if (raw.empty() || raw.front() == '/' || raw.find_first_of(":<>|\"*?") != raw.npos ||
        std::any_of(raw.begin(), raw.end(), [](unsigned char c) { return c < 32; }))
        return {};
    if (!lower(raw.substr(raw.size() > 3 ? raw.size() - 3 : 0)).ends_with(".md"))
        return {};
    const auto p = fs::path(std::u8string(raw.begin(), raw.end()));
    if (p.has_root_path())
        return {};
    for (const auto &component : p) {
        auto bytes = component.u8string();
        if (bytes.empty() || bytes.front() == u8'.' || bytes.back() == u8' ' || bytes.back() == u8'.')
            return {};
        const auto dot = bytes.find(u8'.');
        auto base =
            lower(std::string(bytes.begin(), bytes.begin() + (dot == bytes.npos ? bytes.size() : dot)));
        if (base == "con" || base == "aux" || base == "prn" || base == "nul" || base == "conin$" ||
            base == "conout$" ||
            (base.size() == 4 && (base.starts_with("com") || base.starts_with("lpt")) && base.back() >= '0' &&
             base.back() <= '9'))
            return {};
    }
    return raw;
}

// Optional files may be missing. A present but invalid canonical graph must surface an error.
std::string readOptional(const fs::path &vault, const fs::path &relative, std::uintmax_t maxBytes) {
    auto path = vault;
    for (const auto &part : relative) {
        path /= part;
#ifdef _WIN32
        if (brain::storage::unusableExisting(path))
            throw std::runtime_error("An Atlas data path is unavailable or crosses a link.");
#else
        if (fs::is_symlink(path))
            throw std::runtime_error("An Atlas data path crosses a symbolic link.");
#endif
    }
    if (!fs::exists(path))
        return {};
    if (!fs::is_regular_file(path))
        throw std::runtime_error("Expected an Atlas data file.");
    const auto size = fs::file_size(path);
    if (!size || size > maxBytes)
        throw std::runtime_error("Invalid Atlas data file size.");
    std::string bytes(static_cast<size_t>(size), '\0');
    std::ifstream file(path, std::ios::binary);
    if (!file.read(bytes.data(), static_cast<std::streamsize>(size)))
        throw std::runtime_error("Could not read the complete Atlas file.");
    return bytes;
}

std::uint32_t color(int index) {
    double hue = std::fmod(index * 137.508, 360.0);
    if (hue >= 280 && hue <= 330)
        hue = std::fmod(hue + 60, 360.0);
    double light = std::array{0.50, 0.58, 0.44}[index % 3],
           sat = std::array{0.62, 0.55, 0.70}[(index / 3) % 3];
    auto channel = [&](int n) {
        const double k = std::fmod(n + hue / 30.0, 12.0);
        return static_cast<unsigned>(
            std::lround(255 * (light - sat * std::min(light, 1 - light) *
                                           std::clamp(std::min(k - 3.0, 9.0 - k), -1.0, 1.0))));
    };
    return (channel(0) << 16) | (channel(8) << 8) | channel(4);
}

struct Assignment {
    std::string parent, community, role, label, path;
};
struct Branch {
    Node node;
    std::string parent;
};
struct RawNode {
    Node node;
    std::string community, communityLabel;
};
struct RawEdge {
    std::string a, b;
};
struct Input {
    Branch root;
    std::vector<Branch> groups, areas;
    std::vector<RawNode> graph;
    std::vector<RawEdge> links;
    std::unordered_map<std::string, Assignment> assignments;
    bool curatedLevels = false;
    std::unordered_set<std::string> archivedIds;
};

void readAtlas(Input &input, const std::string &bytes) {
    brain::graph_io::AtlasDisplayReader reader(
        true, [&](const std::string &type, const std::string &key, const Json &row) {
            if (type == "archived_groups") {
                auto id = field(row, "id");
                if (!id.empty()) input.archivedIds.insert(std::move(id));
            } else if (type == "assignments") {
                std::string parent;
                for (auto k : {"micro", "sub", "leaf", "community", "area"})
                    if (!(parent = field(row, k)).empty())
                        break;
                input.assignments.emplace(key,
                                          Assignment{parent, field(row, "community"), field(row, "role"),
                                                     field(row, "label", key), notePath(field(row, "path"))});
            } else if (type == "root" || type == "groups" || type == "areas") {
                Branch b;
                b.node.id = field(row, "id");
                if (b.node.id.empty())
                    return;
                b.node.label = field(row, "label", b.node.id);
                b.node.path = notePath(field(row, "path"));
                b.parent = field(row, "parent", field(row, "area"));
                auto kind = field(row, "kind");
                b.node.kind = kind == "community" || type == "areas" ? Kind::Community
                              : kind == "microcommunity"             ? Kind::Micro
                                                                     : Kind::Sub;
                if (kind == "community")
                    input.curatedLevels = true;
                if (type == "root") {
                    b.node.kind = Kind::Root;
                    input.root = std::move(b);
                } else
                    (type == "areas" ? input.areas : input.groups).push_back(std::move(b));
            }
        });
    if (!Json::sax_parse(bytes, &reader))
        throw std::runtime_error("Could not parse Atlas data.");
    if (input.root.node.id.empty())
        throw std::runtime_error("Atlas is missing its root node.");
}

void readGraph(Input &input, const std::string &bytes, bool markdown) {
    brain::graph_io::Reader reader(false, [&](const std::string &type, const std::string &, const Json &row) {
        if (type == "nodes") {
            RawNode raw;
            auto &n = raw.node;
            n.id = field(row, "id");
            if (n.id.empty() || input.archivedIds.contains(n.id))
                return;
            n.label = field(row, "label", field(row, "name", n.id));
            auto path = markdown ? n.id : field(row, "source_file", field(row, "path"));
            std::replace(path.begin(), path.end(), '\\', '/');
            n.path = notePath(path);
            n.description = field(row, "description");
            n.kind = field(row, "node_kind") == "source_excerpt" ? Kind::Source : Kind::Note;
            raw.community = field(row, "community");
            raw.communityLabel = field(row, "community_name");
            input.graph.push_back(std::move(raw));
        } else {
            auto relation = field(row, "relation_type");
            if (relation != "atlas_membership" && relation != "cortex_glossary")
                input.links.push_back({field(row, "source"), field(row, "target")});
        }
    });
    if (!Json::sax_parse(bytes, &reader))
        throw std::runtime_error("Could not parse graph data.");
    if (!reader.seen.contains("nodes"))
        throw std::runtime_error("Graphify graph is missing its nodes array.");
}

void place(Model &model, const std::vector<int> &order, const std::vector<std::vector<int>> &kids,
           const Json &saved) {
    auto &nodes = model.nodes;
    std::vector<double> radius(nodes.size(), 3.8);
    for (auto it = order.rbegin(); it != order.rend(); ++it) {
        const int p = *it;
        auto children = kids[p];
        if (children.empty())
            continue;
        // Put larger branches first, then fill each concentric ring according to its children's sizes.
        std::stable_sort(children.begin(), children.end(),
                         [&](int a, int b) { return radius[a] > radius[b]; });
        double outer = p == model.root ? 60.0 : 8.0;
        size_t begin = 0;
        while (begin < children.size()) {
            const double big = radius[children[begin]], ring = outer + big + 3;
            size_t end = begin;
            double used = 0;
            while (end < children.size()) {
                double angle = 2 * std::asin(std::min(0.98, (radius[children[end]] + 1.5) / ring));
                if (used + angle > tau && end > begin)
                    break;
                used += angle;
                ++end;
            }
            double angle = golden * (begin + 1);
            for (size_t i = begin; i < end; ++i) {
                int k = children[i];
                double span = 2 * std::asin(std::min(0.98, (radius[k] + 1.5) / ring)) * tau / used;
                nodes[k].x = static_cast<float>(ring * std::cos(angle + span / 2));
                nodes[k].y = static_cast<float>(ring * std::sin(angle + span / 2));
                angle += span;
            }
            outer = ring + big + 3;
            begin = end;
        }
        radius[p] = outer;
    }
    for (const int k : order) {
        auto &n = nodes[k];
        const auto it = saved.find(n.id);
        if (it != saved.end() && it->is_array() && it->size() >= 2 && (*it)[0].is_number() &&
            (*it)[1].is_number()) {
            double x = (*it)[0].get<double>(), y = (*it)[1].get<double>();
            if (std::abs(x) < 1e8 && std::abs(y) < 1e8) {
                n.x = static_cast<float>(x);
                n.y = static_cast<float>(y);
                continue;
            }
        }
        if (n.parent >= 0) {
            n.x += nodes[n.parent].x;
            n.y += nodes[n.parent].y;
        }
    }
}
Model assemble(Input input, const VaultAccess &access, const Json &positions) {
    Model m;
    std::unordered_map<std::string, int> ids;
    std::vector<std::string> parentNames;
    auto hidden = std::move(input.archivedIds);
    std::unordered_set<std::string> graphIds;
    for (const auto &raw : input.graph)
        graphIds.insert(raw.node.id);
    auto syntheticId = [&](std::string id) {
        while (ids.contains(id) || graphIds.contains(id))
            id += '~';
        return id;
    };
    auto add = [&](Node node, std::string parent) {
        const int index = static_cast<int>(m.nodes.size());
        auto [it, inserted] = ids.emplace(node.id, index);
        if (!inserted)
            return it->second;
        parentNames.push_back(std::move(parent));
        m.nodes.push_back(std::move(node));
        return index;
    };
    if (input.root.node.id.empty()) {
        input.root.node.id = syntheticId("@atlas/root");
        input.root.node.label = "Knowledge Atlas";
        input.root.node.kind = Kind::Root;
    }
    const auto rootId = input.root.node.id;
    m.root = add(std::move(input.root.node), {});
    for (auto &b : input.areas) {
        if (hidden.contains(b.node.id))
            continue;
        if (input.curatedLevels)
            hidden.insert(b.node.id);
        else
            add(std::move(b.node), rootId);
    }
    for (auto &b : input.groups) {
        if (hidden.contains(b.node.id))
            continue;
        if (access.excludePath && !b.node.path.empty() && access.excludePath(b.node.path)) {
            hidden.insert(b.node.id);
            continue;
        }
        if (b.node.kind == Kind::Community || hidden.contains(b.parent))
            b.parent = rootId;
        add(std::move(b.node), std::move(b.parent));
    }

    const bool curated = !input.groups.empty() || !input.assignments.empty();
    StrMap looseGroups;
    auto fallbackParent = [&](const RawNode &raw) -> std::string {
        if (curated && input.curatedLevels)
            return rootId;
        // Small hand-authored Atlases often name one area without an assignment table.
        if (curated && input.areas.size() == 1 && m.nodes.size() > 1)
            return m.nodes[1].id;
        std::string key = raw.community, label = raw.communityLabel;
        if (key.empty()) {
            auto slash = raw.node.path.find('/');
            label = slash == std::string::npos ? "Notes" : raw.node.path.substr(0, slash);
            key = "folder/" + label;
        } else if (label.empty())
            label = "Community " + key;
        auto found = looseGroups.find(key);
        if (found != looseGroups.end())
            return found->second;
        Node group;
        group.kind = Kind::Community;
        group.id = syntheticId("@atlas/community/" + key);
        group.label = std::move(label);
        auto id = group.id;
        add(std::move(group), rootId);
        looseGroups.emplace(key, id);
        return id;
    };
    std::unordered_map<std::string, int> excerptParents;
    std::vector<int> excerpts;
    auto insertLeaf = [&](RawNode raw) {
        auto &node = raw.node;
        if (hidden.contains(node.id))
            return;
        if (access.excludePath && !node.path.empty() && access.excludePath(node.path))
            return;
        auto known = ids.find(node.id);
        if (known != ids.end()) {
            auto &branch = m.nodes[known->second];
            if (branch.path.empty())
                branch.path = node.path;
            if (branch.description.empty())
                branch.description = std::move(node.description);
            return;
        }
        auto assign = input.assignments.find(node.id);
        std::string parent;
        if (assign != input.assignments.end()) {
            const auto &a = assign->second;
            parent = ids.contains(a.parent) ? a.parent : a.community;
            if (a.role == "source")
                node.kind = Kind::Source;
        }
        if (!ids.contains(parent))
            parent = fallbackParent(raw);
        node.excerpt = node.kind == Kind::Source &&
                       lower(node.path).starts_with("central neuron/documentary records/technical excerpts/");
        bool isExcerpt = node.excerpt;
        int index = add(std::move(node), parent);
        if (isExcerpt) {
            ++excerptParents[parent];
            excerpts.push_back(index);
        }
    };
    for (auto &raw : input.graph)
        insertLeaf(std::move(raw));
    if (input.graph.empty()) {
        for (const auto &[id, assignment] : input.assignments) {
            RawNode raw;
            raw.node.id = id;
            raw.node.label = assignment.label;
            raw.node.path = assignment.path;
            insertLeaf(std::move(raw));
        }
    }
    if (!excerpts.empty()) {
        auto parent =
            std::max_element(excerptParents.begin(), excerptParents.end(), [](const auto &a, const auto &b) {
                return a.second == b.second ? a.first > b.first : a.second < b.second;
            });
        Node group;
        group.label = "Technical Excerpts";
        group.id = syntheticId("@atlas/display/technical-excerpts");
        group.kind = Kind::Micro;
        m.excerptGroup = add(std::move(group), parent->first);
        m.excerptCount = static_cast<int>(excerpts.size());
        for (int k : excerpts)
            parentNames[k] = m.nodes[m.excerptGroup].id;
    }

    std::vector<std::vector<int>> children(m.nodes.size());
    for (int k = 0; k < static_cast<int>(m.nodes.size()); ++k) {
        if (k == m.root)
            continue;
        auto p = ids.find(parentNames[k]);
        m.nodes[k].parent = p != ids.end() && p->second != k ? p->second : m.root;
    }
    // Break malformed cyclic parent chains once, without recursive traversal of untrusted input.
    std::vector<unsigned char> visited(m.nodes.size());
    visited[m.root] = 2;
    std::vector<int> chain;
    for (int k = 0; k < static_cast<int>(m.nodes.size()); ++k) {
        if (visited[k])
            continue;
        chain.clear();
        int p = k;
        while (!visited[p]) {
            visited[p] = 1;
            chain.push_back(p);
            p = m.nodes[p].parent;
        }
        if (visited[p] == 1)
            m.nodes[p].parent = m.root;
        for (int i : chain)
            visited[i] = 2;
    }
    for (int k = 0; k < static_cast<int>(m.nodes.size()); ++k) {
        const auto &n = m.nodes[k];
        if (n.parent >= 0)
            children[n.parent].push_back(k);
        if (n.kind == Kind::Community)
            m.communities.push_back({n.label, k, 0, 0});
    }
    std::sort(m.communities.begin(), m.communities.end(), [](const Community &a, const Community &b) {
        return a.label == b.label ? a.node < b.node : a.label < b.label;
    });
    for (int i = 0; i < static_cast<int>(m.communities.size()); ++i) {
        auto &group = m.communities[i];
        m.nodes[group.node].community = i;
        group.rgb = color(i);
    }
    std::vector<int> order{m.root};
    for (size_t i = 0; i < order.size(); ++i) {
        const int p = order[i];
        for (int k : children[p]) {
            auto &n = m.nodes[k];
            if (n.community < 0)
                n.community = m.nodes[p].community;
            if (n.community >= 0 && (n.kind == Kind::Note || n.kind == Kind::Source))
                ++m.communities[n.community].count;
            order.push_back(k);
        }
    }
    place(m, order, children, positions);
    std::unordered_set<std::uint64_t> seen;
    auto addEdge = [&](int a, int b, bool idea) {
        auto key = (std::uint64_t(std::min(a, b)) << 32) | std::uint32_t(std::max(a, b));
        if (a != b && seen.insert(key).second)
            m.edges.push_back({a, b, idea});
    };
    for (int k : order)
        if (m.nodes[k].parent >= 0)
            addEdge(m.nodes[k].parent, k, false);
    for (const auto &link : input.links) {
        auto a = ids.find(link.a), b = ids.find(link.b);
        if (a != ids.end() && b != ids.end() && a->second != m.root && b->second != m.root)
            addEdge(a->second, b->second, true);
    }
    m.foldedSearch.reserve(m.nodes.size());
    for (const auto &n : m.nodes)
        m.foldedSearch.push_back(lower(n.label + "\n" + n.path + "\n" + n.id));
    return m;
}
} // namespace

Model load(const fs::path &vault, const VaultAccess &access) {
#ifdef _WIN32
    auto folder = brain::storage::localFolder(vault);
#else
    auto folder = fs::canonical(vault);
#endif
    const fs::path dir = "graphify-out";
    Input input;
    {
        auto bytes = readOptional(folder, dir / "atlas.json", 512ull << 20);
        if (!bytes.empty())
            readAtlas(input, bytes);
    }
    {
        auto bytes = readOptional(folder, dir / "graph.json", 512ull << 20);
        if (!bytes.empty())
            readGraph(input, bytes, false);
        else if (input.root.node.id.empty()) {
            if (!access.markdownGraph)
                throw std::runtime_error("No Atlas or Graphify graph found. Open this vault in IA Brain to "
                                         "index its Markdown notes.");
            readGraph(input, access.markdownGraph(), true);
        }
    }
    Json positions = Json::object();
    try {
        auto bytes = readOptional(folder, dir / "app" / "positions.json", 32ull << 20);
        if (!bytes.empty()) {
            auto parsed = Json::parse(bytes);
            if (parsed.is_object())
                positions = std::move(parsed);
        }
    } catch (const std::exception &) { /* Saved coordinates are an optional layout hint. */
    }
    return assemble(std::move(input), access, positions);
}

std::vector<unsigned char> Model::visible(const Filter &f) const {
    std::vector<unsigned char> result(nodes.size());
    for (size_t i = 0; i < nodes.size(); ++i) {
        auto &n = nodes[i];
        if (n.kind == Kind::Root) {
            result[i] = 1;
            continue;
        }
        if (f.community >= 0 && n.community != f.community)
            continue;
        switch (n.kind) {
        case Kind::Root:
            break;
        case Kind::Community:
            result[i] = 1;
            break;
        case Kind::Sub:
            result[i] = f.level >= 1;
            break;
        case Kind::Micro:
            result[i] = f.level >= 2;
            break;
        case Kind::Note:
            result[i] = f.level >= 3 && f.notes;
            break;
        case Kind::Source:
            result[i] = f.level >= 3 && f.sources && (!n.excerpt || f.excerpts);
            break;
        }
    }
    return result;
}
std::vector<int> Model::search(const std::string &input, const Filter &f, size_t limit) const {
    std::vector<int> exact, prefix, other;
    auto pattern = lower(input);
    if (pattern.empty() || limit == 0)
        return {};
    auto mask = visible(f);
    for (int i = 0; i < static_cast<int>(nodes.size()); ++i) {
        if (!mask[i])
            continue;
        const auto &key = foldedSearch[i];
        auto pos = key.find(pattern);
        if (pos == std::string::npos)
            continue;
        auto &bucket =
            pos == 0 ? (key.size() > pattern.size() && key[pattern.size()] == '\n' ? exact : prefix) : other;
        if (bucket.size() < limit)
            bucket.push_back(i);
    }
    for (const auto *bucket : {&prefix, &other})
        exact.insert(exact.end(), bucket->begin(),
                     bucket->begin() + std::min(limit - exact.size(), bucket->size()));
    return exact;
}
} // namespace native_atlas
