#pragma once
#include <filesystem>
#include <string>

namespace brain {
// The native host selects peer with its folder picker and binds it to root.
std::string sync_request(const std::filesystem::path& root,
                         const std::filesystem::path& peer,
                         const std::string& command,
                         const std::string& payload_json);
}
