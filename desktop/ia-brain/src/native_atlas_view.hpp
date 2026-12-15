#pragma once
#include <windows.h>
#include <filesystem>
#include <functional>
#include <string>
#include "native_atlas_model.hpp"
namespace native_atlas {
// The callback receives a validated, vault-relative Markdown path.
HWND show(HWND owner, const std::filesystem::path& vault, std::function<void(std::wstring)> openNote, VaultAccess access = {});
// Drain remaining loaders after the message loop, before vault services shut down.
void finish_loads() noexcept;
// Paints the initial view with the same renderer as the live window, at 96 DPI.
bool render_preview(const std::filesystem::path& vault, HDC target, int width, int height);
}
