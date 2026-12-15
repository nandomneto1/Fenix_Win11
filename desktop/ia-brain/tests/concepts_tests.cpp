#include "concepts.hpp"
#include "host_util.hpp"
#include <iostream>

int main() {
    using namespace brain;
    const auto dir = fs::temp_directory_path() /
                     ("ia-brain-concept-regression-" + std::to_string(GetCurrentProcessId()) + "-" +
                      std::to_string(GetTickCount64()));
    if (!fs::create_directory(dir))
        return 2;
    struct Cleanup {
        fs::path p;
        ~Cleanup() {
            std::error_code ec;
            if (p.parent_path() == fs::temp_directory_path(ec) &&
                p.filename().wstring().starts_with(L"ia-brain-concept-regression-"))
                fs::remove_all(p, ec);
        }
    } cleanup{dir};
    try {
        std::ofstream(dir / "A.md")
            << "---\ntags: [Space]\n---\n# Observatory\nSolar wind travels.\nStudy [[Plasma|field]] "
               "and #orbit.\n```js\nsecret function\n```\n`never indexed`\n";
        std::ofstream(dir / "B.md")
            << "# Field records\nSolar wind travels.\n~~~\nsecret function\n~~~\n`never indexed`\n";
        fs::create_directory(dir / "graphify-out");
        std::ofstream(dir / "graphify-out" / "graph.json") << "original";
        auto result = json::parse(build_concept_graph(dir, "{}"));
        if (result.at("files") != 2 || result.at("inferred").get<int>() < 1)
            throw std::runtime_error("Cross-note phrase extraction failed.");
        auto path = dir / fs::path(result.at("path").get<std::string>());
        auto first = read_small(path, 1024 * 1024);
        auto graph = json::parse(first);
        auto hasLink = [&](const std::string &dst, const std::string &reason, const std::string &conf) {
            for (auto &e : graph["links"])
                if (e["target"] == dst && e["relation"] == reason && e["confidence"] == conf &&
                    e.contains("source_location"))
                    return true;
            return false;
        };
        if (!hasLink("concept:solar wind", "shared phrase", "INFERRED") ||
            !hasLink("concept:plasma", "wiki mention", "EXTRACTED") ||
            !hasLink("concept:orbit", "tag", "EXTRACTED") ||
            !hasLink("concept:space", "tag", "EXTRACTED") ||
            !hasLink("concept:observatory", "heading", "EXTRACTED"))
            throw std::runtime_error("Missing concept provenance.");
        if (first.find("secret function") != std::string::npos ||
            first.find("never indexed") != std::string::npos)
            throw std::runtime_error("Code leaked into concept index.");
        build_concept_graph(dir, "{}");
        if (read_small(path, 1024 * 1024) != first ||
            read_small(dir / "graphify-out" / "graph.json", 100) != "original")
            throw std::runtime_error("Rebuild is unstable or touched an imported graph.");
        std::ofstream(dir/"graphify-out"/"atlas.json")<<"{}";
        std::ofstream(dir/"graphify-out"/"english-retrieval.sqlite")<<"fixture";
        bool protectedVault=false;try{build_concept_graph(dir,"{}");}catch(const std::exception&){protectedVault=true;}
        if(!protectedVault||read_small(path,1024*1024)!=first)throw std::runtime_error("Curated graph extraction gate failed.");
        std::cout << "Concept extraction, source locations, evidence classes, exclusions, "
                     "deterministic rebuild and input preservation passed.\n";
        return 0;
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
