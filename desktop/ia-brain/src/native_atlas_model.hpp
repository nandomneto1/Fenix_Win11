#pragma once
#include <cstdint>
#include <filesystem>
#include <functional>
#include <string>
#include <vector>

namespace native_atlas {
enum class Kind { Root, Community, Sub, Micro, Note, Source };
struct Node {
    std::string id, label, path, description;
    Kind kind = Kind::Note;
    int parent = -1, community = -1;
    float x = 0, y = 0;
    bool excerpt = false;
};
struct Edge {
    int from, to;
    bool idea;
};
struct Community {
    std::string label;
    int node, count;
    std::uint32_t rgb;
};
struct Filter {
    int level = 3; // 0 community, 1 sub, 2 micro, 3 all
    int community = -1;
    bool notes = true, sources = true, excerpts = false, ideas = false;
};
struct Model {
    std::vector<Node> nodes;
    std::vector<Edge> edges;
    std::vector<Community> communities;
    int root = -1, excerptGroup = -1, excerptCount = 0;
    std::vector<std::string> foldedSearch;
    std::vector<unsigned char> visible(const Filter &filter) const;
    std::vector<int> search(const std::string &query, const Filter &filter, size_t limit = 40) const;
};
struct VaultAccess {
    std::function<std::string()> markdownGraph;
    std::function<bool(const std::string &)> excludePath;
};
Model load(const std::filesystem::path &vault, const VaultAccess &access = {});
} // namespace native_atlas
