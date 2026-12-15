#pragma once
#include <filesystem>
#include <string>

namespace brain {
std::filesystem::path safe_vault_path(const std::filesystem::path& root,
                                     const std::string& relative);
// All paths crossing the JSON interface are UTF-8 and relative to the vault.
// A failed operation throws std::runtime_error with a user-facing message.
std::string vault_request(const std::filesystem::path& root,
                          const std::string& command,
                          const std::string& payload_json);
}
