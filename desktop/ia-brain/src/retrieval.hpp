#pragma once
#include <filesystem>
#include <string>
namespace brain {
std::string retrieval_request(const std::filesystem::path& root,const std::string& command,const std::string& payload);
}
