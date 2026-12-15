#pragma once
#include <filesystem>
#include <string>
namespace brain {
std::string build_code_index(const std::filesystem::path& root,const std::string& payload);
}
