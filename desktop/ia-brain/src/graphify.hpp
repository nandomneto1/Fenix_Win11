#pragma once

#include <filesystem>
#include <string>

namespace brain {
// A graph.* request returns a JSON object, or throws with a user-readable error.
std::string graphify_request(const std::filesystem::path &root, const std::string &command,
                             const std::string &payload_json);
} // namespace brain
