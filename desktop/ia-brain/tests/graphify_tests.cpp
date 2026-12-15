#include "graphify.hpp"
#include "json.hpp"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace fs = std::filesystem;
using Json = nlohmann::json;
namespace {
void check(bool ok, const char *reason) {
    if (!ok)
        throw std::runtime_error(reason);
}
void write(const fs::path &path, const std::string &bytes) {
    fs::create_directories(path.parent_path());
    std::ofstream s(path, std::ios::binary);
    s << bytes;
    if (!s)
        throw std::runtime_error("Could not write to the temporary test vault.");
}
Json read(const fs::path &file) {
    std::ifstream s(file, std::ios::binary);
    return Json::parse(s);
}
struct Fixture {
    fs::path root;
    Fixture() {
        auto base = fs::temp_directory_path();
        for (unsigned i = 0; i < 100; ++i) {
            auto candidate = base / ("ia-brain-graph-test-" + std::to_string(GetCurrentProcessId()) +
                                     "-" + std::to_string(GetTickCount64()) + "-" + std::to_string(i));
            if (fs::create_directory(candidate)) {
                root = fs::canonical(candidate);
                return;
            }
        }
        throw std::runtime_error("Could not reserve a test folder.");
    }
    ~Fixture() {
        std::error_code ec;
        if (root.parent_path() == fs::canonical(fs::temp_directory_path(), ec) &&
            root.filename().string().starts_with("ia-brain-graph-test-"))
            fs::remove_all(root, ec);
    }
};
Json call(const fs::path &root, const std::string &command, Json payload = Json::object()) {
    return Json::parse(brain::graphify_request(root, command, payload.dump()));
}
bool fails(const fs::path &root, const std::string &command, Json p) {
    try {
        call(root, command, p);
        return false;
    } catch (const std::exception &) {
        return true;
    }
}
void checkGraphify(const fs::path &root) {
    auto input = root / "graphify-out" / "graph.json";
    // Numeric IDs, links-before-nodes order, parallel links and an inactive record.
    Json fixture = {
        {"nodes",
         {{{"id", 1},
           {"label", "Café"},
           {"source_file", "Café.md"},
           {"community", 3},
           {"community_name", "Reading"}},
          {{"id", 2}, {"label", "Paper"}, {"source_file", "paper.md"}, {"community", 3}},
          {{"id", "orphan"}, {"label", "Isolated"}, {"source_file", "../outside.md"}}}},
        {"links",
         {{{"source", 1},
           {"target", 2},
           {"relation", "cites"},
           {"confidence", "EXTRACTED"},
           {"confidence_score", 0.75},
           {"navigation_only", true},
           {"factual_validation", false}},
          {{"source", 1}, {"target", 2}, {"relation", "mentions"}, {"confidence", "INFERRED"}},
          {{"source", 1}, {"target", 55}, {"relation", "dangling"}}}},
        {"directed", true},
        {"multigraph", true},
        {"graph", {{"custom_field", true}}},
        {"inactive_links", {{{"source", 2}, {"target", "orphan"}}}}};
    write(input, fixture.dump());
    auto source = Json{{"source", "graphify"}};
    auto graph = call(root, "graph.view", source);
    check(graph.at("totalNodes") == 3 && graph.at("totalEdges") == 2, "Graphify counts mismatch.");
    check(graph.at("discardedRecords") == 1, "Dangling link was not reported.");
    auto filtered = source;
    filtered["query"] = "CAFÉ";
    filtered["community"] = "3";
    check(call(root, "graph.view", filtered).at("nodes").at(0).at("id") == "1",
          "Unicode search failed.");
    auto limited = source;
    limited["limit"] = 1;
    check(call(root, "graph.view", limited).at("truncated") == true, "Bounded overview failed.");
    auto detail = source;
    detail["id"] = "1";
    auto d = call(root, "graph.detail", detail);
    auto explanation = call(root, "graph.explain", detail);
    check(explanation.at("citation").at("path") == "Café.md",
          "Node explanation should cite its source.");
    auto query = call(root, "graph.query", {{"source", "graphify"}, {"query", "CAFÉ"}});
    check(query.at("results").size() == 2 && query.at("results").at(0).at("reason") == "match",
          "Text match and graph context missing.");
    const auto &context = query.at("results").at(1);
    check(context.at("reason") == "connection" && context.at("citation").at("path") == "Café.md" &&
              context.at("citation").at("edge").at("confidence") == "EXTRACTED",
          "Adjacent query results must retain evidence.");
    auto impact = call(root, "graph.affected", {{"source", "graphify"}, {"id", "2"}});
    check(impact.at("total") == 1 && impact.at("results").at(0).at("node").at("id") == "1",
          "Reverse dependency traversal failed.");
    check(call(root, "graph.affected", {{"source", "graphify"}, {"id", "1"}}).at("total") == 0,
          "Outgoing references must not be reported as incoming.");
    auto hubs = call(root, "graph.hubs", {{"source", "graphify"}, {"limit", 1}});
    check(hubs.at("results").size() == 1 && hubs.at("results").at(0).at("node").at("degree") == 1,
          "Graph hub ranking failed.");
    check(d.at("totalNeighbors") == 1 && d.at("totalRelations") == 2,
          "Parallel relation handling failed.");
    check(d.at("node").at("degree") == 1, "Degree should count distinct neighbors.");
    check(d.at("relations").at(0).at("confidence") == "EXTRACTED", "Graphify provenance was lost.");
    const auto &evidence = d.at("relations").at(0);
    check(evidence.at("confidence_score") == 0.75 && evidence.at("navigation_only") == true &&
              evidence.at("factual_validation") == false,
          "Graphify relationship metadata was lost.");
    detail["id"] = "orphan";
    check(call(root, "graph.detail", detail).at("node").at("path") == "",
          "External path should not be navigable.");
    auto params = source;
    params["from"] = "2";
    params["to"] = "1";
    params["direction"] = "out";
    check(!call(root, "graph.path", params).at("found").get<bool>(),
          "Directed path ignores edge directions.");
    params["direction"] = "both";
    check(call(root, "graph.path", params).at("path").size() == 2, "Bidirectional path missing.");
    params["to"] = "orphan";
    check(!call(root, "graph.path", params).at("found").get<bool>(),
          "Unreachable node reported reachable.");
    params["from"] = "orphan";
    check(call(root, "graph.path", params).at("path").size() == 1,
          "Identity path should have one vertex.");
    check(fails(root, "graph.detail", {{"source", "graphify"}, {"id", "missing"}}),
          "Missing node should be an error.");
    auto out = call(root, "graph.export", source);
    auto copy = fs::path(std::u8string(out.at("path").get_ref<const std::string &>().begin(),
                                       out.at("path").get_ref<const std::string &>().end()));
    check(read(copy) == fixture, "A raw Graphify export lost data.");
    check(copy.parent_path() == root / ".ia-brain" / "exports", "Unexpected export location.");
    check(call(root, "graph.export", source)["path"] != out["path"],
          "Graph exports should have unique names.");

    Json atlas = {{"root", {{"id", "r"}, {"label", "Root"}}},
                  {"areas", {{{"id", "area"}, {"label", "Science"}, {"parent", "r"}}}},
                  {"groups",
                   {{{"id", "group"},
                     {"label", "Literature"},
                     {"parent", "area"},
                     {"area", "area"},
                     {"kind", "community"}}}},
                  {"assignments",
                   {{"1", {{"leaf", "group"}, {"area", "area"}}},
                    {"manual", {{"leaf", "group"}, {"area", "area"}}}}},
                  {"level_bridges", Json::array()}};
    write(root / "graphify-out" / "atlas.json", atlas.dump());
    auto a = call(root, "graph.path", {{"source", "atlas"}, {"from", "r"}, {"to", "1"}});
    check(a.at("path").size() == 4, "Atlas hierarchy not connected.");
    check(a.at("path").at(3).at("label") == "Café", "Atlas failed to join source labels.");
    auto neighborhood = call(root, "graph.neighbors", {{"source", "atlas"}, {"id", "r"}, {"depth", 0}});
    check(neighborhood.at("nodes").size() == 1, "Zero-hop neighborhood must contain only its center.");
    write(root/"New plant.md","# New plant\n");
    write(root/"graphify-out"/"app"/"positions.json",R"({"group":[12.5,20],"absent":[1,2]})");
    const auto tree=call(root,"graph.atlasIndex");
    check(tree.at("nodes").size()==5&&tree.at("positions").size()==1,"Full Atlas or saved positions are missing.");
    Json edit={{"path","New plant.md"},{"parent","group"},{"revision",tree.at("revision")}};
    const auto assigned=call(root,"graph.atlasAssign",edit);
    check(read(root/fs::u8path(assigned.at("backup").get<std::string>()))==atlas,"Atlas backup differs from original.");
    check(fails(root,"graph.atlasAssign",edit),"Stale Atlas revision accepted.");
    auto newRoute=call(root,"graph.path",{{"source","atlas"},{"from","r"},{"to",assigned.at("id")}});
    check(newRoute.at("path").back().at("path")=="New plant.md","New Atlas member missing its source note.");

    fs::create_directories(root / ".ia-brain" / "code-index" / "graphify-out");
    auto code = root / ".ia-brain" / "code-index" / "graphify-out" / "graph.json";
    write(code, R"({"nodes":[{"id":"function"}],"edges":[]})");
    check(call(root, "graph.view", {{"source", "code"}}).at("totalNodes") == 1,
          "Generated code graph not found.");

    fixture["nodes"].push_back({{"id", "extra"}});
    write(input, fixture.dump());
    check(call(root, "graph.view", source).at("totalNodes") == 4,
          "File change did not invalidate graph cache.");
    write(input, R"({"nodes":"invalid","links":[]})");
    check(fails(root, "graph.view", source), "Invalid graph schema was accepted.");
    write(input, "{");
    check(fails(root, "graph.view", source), "Invalid graph JSON was accepted.");
}
void checkNotes(const fs::path &root) {
    write(root / "Alpha.md", "# Alpha\n\n[[Beta]]");
    write(root / "Beta.md", "# Beta\n\n[[Gamma]]");
    write(root / "Gamma.md", "# Gamma");
    write(root / "Solo.md", "# Solo");
    auto source = Json{{"source", "notes"}};
    auto g = call(root, "graph.view", source);
    check(g.at("totalNodes") == 4 && g.at("totalEdges") == 2, "Native notes graph missing links.");
    check(g.at("communities").size() >= 2, "Graph community detection failed.");
    auto p = call(root, "graph.path", {{"source", "notes"}, {"from", "Alpha.md"}, {"to", "Gamma.md"}});
    check(p.at("path").size() == 3, "Native notes shortest path failed.");
    auto result = call(root, "graph.export", source);
    std::string exported = result.at("path");
    auto j = read(fs::path(std::u8string(exported.begin(), exported.end())));
    check(j.at("nodes").size() == 4 && j.at("links").size() == 2,
          "Native note-link export is incomplete.");
}
} // namespace
int main() {
    try {
        Fixture f;
        check(call(f.root, "graph.sources").at("sources").size() == 5,
              "Graph sources inventory failed.");
        checkGraphify(f.root);
        Fixture notes;
        checkNotes(notes.root);
        std::cout << "Graphify import, Atlas, traversal, code graph, exports and native note graphs "
                     "passed.\n";
        return 0;
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
