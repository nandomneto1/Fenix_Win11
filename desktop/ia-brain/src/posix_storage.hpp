#pragma once
// POSIX counterpart of cloud_files.hpp for the Linux edition. Same contract:
// reject paths that cross a symbolic link and paths that cannot be inspected.
#include <filesystem>
#include <stdexcept>
#include <sys/stat.h>
#include <cerrno>

namespace brain::storage {
inline bool unusableExisting(const std::filesystem::path& path) {
    struct stat st{};
    if (::lstat(path.c_str(), &st) != 0) return errno != ENOENT && errno != ENOTDIR;
    return S_ISLNK(st.st_mode);
}
inline std::filesystem::path localFolder(const std::filesystem::path& supplied) {
    if (supplied.empty()) throw std::runtime_error("Choose a vault folder first.");
    auto result = std::filesystem::absolute(supplied).lexically_normal();
    if (result.has_filename() == false && result.has_parent_path()) result = result.parent_path();
    for (auto current = result; current.has_relative_path(); current = current.parent_path()) {
        struct stat st{};
        if (::lstat(current.c_str(), &st) != 0 || S_ISLNK(st.st_mode))
            throw std::runtime_error("Choose a locally available folder whose path does not cross a link.");
        if (current == current.parent_path()) break;
    }
    struct stat st{};
    if (::stat(result.c_str(), &st) != 0 || !S_ISDIR(st.st_mode)) throw std::runtime_error("The vault path must be a directory.");
    return result;
}
}
