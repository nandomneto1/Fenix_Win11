#pragma once
#include <filesystem>
#include <string>

namespace brain {
// Build a local concept graph from vault Markdown and publish one Graphify JSON file.
std::string build_concept_graph(const std::filesystem::path &root, const std::string &payload);
} // namespace brain
