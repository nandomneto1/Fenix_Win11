#pragma once
#include <windows.h>
#include <filesystem>
#include <string>
#include <stdexcept>
#include <fstream>
#include <vector>
#include "json.hpp"
#include "cloud_files.hpp"

namespace brain {
namespace fs = std::filesystem;
using json = nlohmann::json;

inline std::string utf8(std::wstring_view text) {
    if (text.empty()) return {};
    int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    if (!size) throw std::runtime_error("Invalid Windows path or text.");
    std::string result(size, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), size, nullptr, nullptr);
    return result;
}
inline std::wstring wide(std::string_view text) {
    if (text.empty()) return {};
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
    if (!size) throw std::runtime_error("The text contains invalid UTF-8.");
    std::wstring result(size, L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), size);
    return result;
}
inline fs::path executable_folder() {
    std::vector<wchar_t> buffer(32768);
    DWORD n = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (!n || n >= buffer.size()) throw std::runtime_error("Cannot locate IA Brain.");
    return fs::path(std::wstring(buffer.data(), n)).parent_path();
}
inline std::string read_small(const fs::path& path, uintmax_t limit) {
    auto size = fs::file_size(path);
    if (size > limit) throw std::runtime_error("This file exceeds the size limit for this view.");
    std::ifstream stream(path, std::ios::binary);
    std::string result(static_cast<size_t>(size), '\0');
    if (!stream.read(result.data(), static_cast<std::streamsize>(size))) throw std::runtime_error("Unable to read the file.");
    return result;
}
inline bool reparse(const fs::path& p) {
    // Existing callers use this predicate to reject unsafe or offline paths.
    return storage::unusableExisting(p);
}
inline void publish_bytes(const fs::path& destination, const std::string& bytes) {
    static volatile LONG serial = 0;
    auto temp = destination;
    temp += L".tmp-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(InterlockedIncrement(&serial));
    HANDLE h = CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot create a temporary file in the destination.");
    DWORD count = 0;
    bool ok = bytes.size() <= MAXDWORD && WriteFile(h, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr)
              && count == bytes.size() && FlushFileBuffers(h);
    CloseHandle(h);
    if (ok) ok = MoveFileExW(temp.c_str(), destination.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
    if (!ok) { DeleteFileW(temp.c_str()); throw std::runtime_error("Unable to publish the file. Check free space and access."); }
}
}
