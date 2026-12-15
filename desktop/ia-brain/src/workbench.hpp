#pragma once
#include <filesystem>
#include <string>
#include <vector>
namespace brain {
std::string workbench_request(const std::filesystem::path& project,const std::string& cmd,const std::string& payload);
int upstream_console(const std::vector<std::wstring>& arguments,bool mcp);
void stop_workbench();
}
