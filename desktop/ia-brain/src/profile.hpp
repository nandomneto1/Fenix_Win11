#pragma once
#include <filesystem>
#include <string>
namespace brain {
bool curated_vault(const std::filesystem::path& root);
bool protected_topic_path(std::wstring path);
std::string profile_info(const std::filesystem::path& root);
}
