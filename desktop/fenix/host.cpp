#include <windows.h>
#include <dwmapi.h>
#include <string_view>
#include <shellapi.h>
#include <wrl.h>
#include <WebView2.h>
#include <filesystem>
#include <string>
#include <thread>
#include <memory>

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;
constexpr auto page = L"https://fenix.local/index.html";
constexpr UINT reply_message = WM_APP + 1;
constexpr COLORREF background = RGB(24, 24, 26);

HWND window;
ComPtr<ICoreWebView2Controller> controller;
ComPtr<ICoreWebView2> web;

std::wstring wide(const std::string& value) {
    auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                                    static_cast<int>(value.size()), nullptr, 0);
    std::wstring result(size, L'\0');
    if (size) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                                  static_cast<int>(value.size()), result.data(), size);
    return result;
}

void requests(HWND target) {
    const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    std::string pending;
    char buffer[8192];
    DWORD read;
    while (ReadFile(input, buffer, sizeof(buffer), &read, nullptr) && read) {
        pending.append(buffer, read);
        for (auto newline = pending.find('\n'); newline != std::string::npos; newline = pending.find('\n')) {
            auto reply = std::make_unique<std::wstring>(wide(pending.substr(0, newline)));
            pending.erase(0, newline + 1);
            if (PostMessageW(target, reply_message, 0, reinterpret_cast<LPARAM>(reply.get()))) reply.release();
        }
    }
    PostMessageW(target, WM_CLOSE, 0, 0);
}

void fail(const wchar_t* message) {
    MessageBoxW(window, message, L"FenixCLI", MB_OK | MB_ICONERROR);
    DestroyWindow(window);
}

void layout() {
    if (!controller) return;
    RECT rect{};
    GetClientRect(window, &rect);
    controller->put_Bounds(rect);
}

HRESULT set_up(ICoreWebView2Controller* created, const fs::path& ui) {
    controller = created;
    controller->get_CoreWebView2(&web);
    if (!web) return E_FAIL;
    ComPtr<ICoreWebView2_3> mapped;
    auto result = web.As(&mapped);
    if (FAILED(result)) return result;
    result = mapped->SetVirtualHostNameToFolderMapping(
        L"fenix.local", ui.c_str(), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY);
    if (FAILED(result)) return result;

    ComPtr<ICoreWebView2Controller2> backgroundController;
    if (SUCCEEDED(controller.As(&backgroundController)))
        backgroundController->put_DefaultBackgroundColor({255, 24, 24, 26});
    ComPtr<ICoreWebView2Settings> settings;
    web->get_Settings(&settings);
    settings->put_AreHostObjectsAllowed(FALSE);
    settings->put_AreDevToolsEnabled(FALSE);
    settings->put_AreDefaultContextMenusEnabled(FALSE);
    EventRegistrationToken token{};
    web->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
        [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
            PWSTR uri = nullptr;
            args->get_Uri(&uri);
            if (!uri || std::wstring_view(uri) != page) args->put_Cancel(TRUE);
            CoTaskMemFree(uri);
            return S_OK;
        }).Get(), &token);
    web->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
        [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
            return args->put_Handled(TRUE);
        }).Get(), &token);
    web->add_PermissionRequested(Callback<ICoreWebView2PermissionRequestedEventHandler>(
        [](ICoreWebView2*, ICoreWebView2PermissionRequestedEventArgs* args) -> HRESULT {
            return args->put_State(COREWEBVIEW2_PERMISSION_STATE_DENY);
        }).Get(), &token);
    web->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
        [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
            PWSTR source = nullptr;
            args->get_Source(&source);
            const bool trusted = source && std::wstring_view(source) == page;
            CoTaskMemFree(source);
            PWSTR json = nullptr;
            if (!trusted || FAILED(args->get_WebMessageAsJson(&json)) || !json) return S_OK;
            const auto length = lstrlenW(json);
            if (length <= 130000) {
                const auto size = WideCharToMultiByte(CP_UTF8, 0, json, length, nullptr, 0, nullptr, nullptr);
                std::string line(size, '\0');
                WideCharToMultiByte(CP_UTF8, 0, json, length, line.data(), size, nullptr, nullptr);
                line += '\n';
                DWORD written;
                WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
            }
            CoTaskMemFree(json);
            return S_OK;
        }).Get(), &token);
    layout();
    return web->Navigate(page);
}

LRESULT CALLBACK procedure(HWND hwnd, UINT message, WPARAM w, LPARAM l) {
    switch (message) {
    case WM_SIZE: layout(); return 0;
    case WM_GETMINMAXINFO: {
        auto* info = reinterpret_cast<MINMAXINFO*>(l);
        info->ptMinTrackSize = {590, 450};
        return 0;
    }
    case reply_message: {
        const std::unique_ptr<std::wstring> reply(reinterpret_cast<std::wstring*>(l));
        if (web) web->PostWebMessageAsJson(reply->c_str());
        return 0;
    }
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(hwnd, message, w, l);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
    int count = 0;
    LPWSTR* args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args || count != 2) {
        LocalFree(args);
        MessageBoxW(nullptr, L"Use the fenix-win11.cmd launcher.", L"FenixCLI", MB_OK);
        return 1;
    }
    const fs::path profile = args[1];
    LocalFree(args);
    wchar_t file[32768];
    const auto length = GetModuleFileNameW(nullptr, file, ARRAYSIZE(file));
    if (!length || length == ARRAYSIZE(file) || FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED)))
        return 1;
    const auto ui = fs::path(std::wstring_view(file, length)).parent_path() / L"ui";
    WNDCLASSW type{};
    type.lpfnWndProc = procedure;
    type.hInstance = instance;
    type.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    type.hbrBackground = CreateSolidBrush(background);
    type.lpszClassName = L"FenixCLIWindow";
    RegisterClassW(&type);
    window = CreateWindowExW(0, type.lpszClassName, L"FenixCLI", WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT, CW_USEDEFAULT, 1180, 820, nullptr, nullptr, instance, nullptr);
    if (!window) { CoUninitialize(); return 1; }
    const BOOL dark = TRUE;
    DwmSetWindowAttribute(window, 20, &dark, sizeof(dark));

    const auto status = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile.c_str(), nullptr,
        Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [ui](HRESULT result, ICoreWebView2Environment* environment) -> HRESULT {
                if (FAILED(result) || !environment) { fail(L"Microsoft Edge WebView2 Runtime is required."); return S_OK; }
                if (FAILED(environment->CreateCoreWebView2Controller(window,
                    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [ui](HRESULT result, ICoreWebView2Controller* created) -> HRESULT {
                            if (FAILED(result) || !created || FAILED(set_up(created, ui)))
                                fail(L"FenixCLI could not open the desktop interface.");
                            return S_OK;
                        }).Get()))) fail(L"FenixCLI could not create the desktop view.");
                return S_OK;
            }).Get());
    if (FAILED(status)) { fail(L"Microsoft Edge WebView2 Runtime is required."); CoUninitialize(); return 1; }
    std::thread(requests, window).detach();
    ShowWindow(window, SW_SHOWNORMAL);
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    if (controller) controller->Close();
    web.Reset();
    controller.Reset();
    CoUninitialize();
    return 0;
}
