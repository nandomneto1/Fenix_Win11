#include "native_atlas_model.hpp"
#include <algorithm>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace fs = std::filesystem;
namespace atlas = native_atlas;
void expect(bool ok, const char *message) {
    if (!ok)
        throw std::runtime_error(message);
}
void write(const fs::path &file, const char *text) {
    std::ofstream stream(file);
    stream << text;
    if (!stream)
        throw std::runtime_error("Fixture write failed.");
}
int find(const atlas::Model &m, const std::string &label) {
    auto it = std::find_if(m.nodes.begin(), m.nodes.end(), [&](const auto &n) { return n.label == label; });
    if (it == m.nodes.end())
        throw std::runtime_error("Missing test node " + label);
    return static_cast<int>(it - m.nodes.begin());
}
int main() {
    const fs::path temp = fs::temp_directory_path() /
                          ("ia-brain-atlas-model-" +
                           std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    if (!fs::create_directory(temp))
        return 1;
    try {
        auto dir = temp / "graphify-out";
        fs::create_directories(dir / "app");
        write(
            dir / "atlas.json",
            R"({"root":{"id":"r","label":"Root"},"groups":[{"id":"c","label":"Science","kind":"community","parent":"r"},{"id":"s","label":"Physics","kind":"subcommunity","parent":"c"}],"assignments":{"a":{"leaf":"s","role":"knowledge"},"b":{"leaf":"s","role":"source"}}})");
        write(
            dir / "graph.json",
            R"({"nodes":[{"id":"a","label":"Matter","source_file":"Matter.md"},{"id":"b","label":"Matter source","source_file":"Central Neuron/Documentary Records/Technical Excerpts/Matter.md"},{"id":"bad","label":"Invalid","source_file":"../outside.md"},{"id":"invalidDevice","label":"Device","source_file":"aux.md"}],"links":[{"source":"a","target":"b"},{"source":"b","target":"a"}]})");
        write(dir / "app" / "positions.json", R"({"a":[77,31]})");
        auto m = atlas::load(temp);
        auto a = find(m, "Matter"), b = find(m, "Matter source"), sub = find(m, "Physics");
        expect(m.nodes[a].parent == sub && m.nodes[a].x == 77 && m.nodes[a].y == 31,
               "Hierarchy or saved coordinates");
        expect(m.nodes[find(m, "Invalid")].path.empty() && m.nodes[find(m, "Device")].path.empty(),
               "Unsafe note path");
        expect(m.excerptCount == 1 && m.nodes[b].parent == m.excerptGroup, "Technical excerpts");
        expect(m.communities.size() == 1 && m.communities.front().count == 2, "Community counts");
        expect(std::count_if(m.edges.begin(), m.edges.end(), [](const auto &e) { return e.idea; }) == 1,
               "Deduplicate idea edges");
        atlas::Filter f;
        expect(!m.visible(f)[b], "Collapsed excerpt");
        f.excerpts = true;
        expect(m.visible(f)[b], "Expanded excerpt");
        auto results = m.search("MaTTeR", f);
        expect(results.size() == 2 && results.front() == a, "Search");
        f.sources = false;
        expect(!m.visible(f)[b], "Source toggle");
        f.level = 0;
        expect(!m.visible(f)[sub] && m.visible(f)[m.root], "Community level");

        // The full vault retains retired map nodes in graph.json, with no live parent or saved
        // position. Displaying them generates a ring of spurious links straight from the root.
        write(dir / "atlas.json", R"({
            "root":{"id":"r","label":"Root"},
            "groups":[{"id":"c","label":"Current","kind":"community","parent":"r"}],
            "assignments":{"live":{"community":"c"}},
            "archived_groups":[{"id":"old","original":{"id":"do-not-read"}},
                               {"id":"moved","label":"Retired"}],
            "archive_index":{"id":"index"}
        })");
        write(dir / "graph.json", R"({
            "nodes":[{"id":"old","label":"Old Map","source_file":"Central Neuron/Atlas/Previous Maps/A.md"},
                     {"id":"moved","label":"Retired Map","source_file":"Moved elsewhere/B.md"},
                     {"id":"live","label":"Current Note","source_file":"90 - Archive/Active.md"}],
            "links":[{"source":"old","target":"live"},{"source":"moved","target":"old"}]
        })");
        m = atlas::load(temp);
        expect(m.nodes.size()==3 && m.edges.size()==2 && m.nodes[find(m,"Current Note")].parent==find(m,"Current"),
               "Archived map IDs and links must be absent; preserve live notes regardless of folder name");
        expect(std::count_if(m.edges.begin(),m.edges.end(),[&](const auto& e){return e.from==m.root;})==1,
               "Only the current community should connect to the root");

        fs::remove(dir / "atlas.json");
        write(
            dir / "graph.json",
            R"({"nodes":[{"id":42,"label":"Ordinary archive","source_file":"90 - Archive/Topic.md","community":7}],"edges":[]})");
        m = atlas::load(temp);
        expect(m.nodes[find(m, "Ordinary archive")].path == "90 - Archive/Topic.md",
               "Graph-only archive folder");
        fs::remove(dir / "graph.json");
        m = atlas::load(
            temp,
            {[] {
                 return R"({"nodes":[{"id":"Travel/A.md","label":"Airport"},{"id":"Travel/B.md","label":"Station"}],"edges":[{"source":"Travel/A.md","target":"Travel/B.md"}]})";
             },
             {}});
        expect(m.communities.size() == 1 && m.communities.front().label == "Travel" &&
                   m.communities.front().count == 2,
               "Plain Markdown folder");
        expect(m.nodes[find(m, "Station")].path == "Travel/B.md", "Markdown path");
        write(dir / "graph.json", "{");
        bool rejected = false;
        try {
            (void)atlas::load(temp);
        } catch (const std::exception &) {
            rejected = true;
        }
        expect(rejected, "Malformed graph");
        fs::remove_all(temp);
        std::cout << "PASS: curated and graph-only imports, Markdown vault, filters, search, idea links, "
                     "saved layout and path guards.\n";
    } catch (const std::exception &ex) {
        fs::remove_all(temp);
        std::cerr << ex.what() << '\n';
        return 1;
    }
}
