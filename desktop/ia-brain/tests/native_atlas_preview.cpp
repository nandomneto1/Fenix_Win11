#ifndef NOMINMAX
#ifndef NOMINMAX
#define NOMINMAX
#endif
#endif
#include <windows.h>
#include <objidl.h>
#include <gdiplus.h>
#include "../src/native_atlas_model.hpp"
#include "../src/native_atlas_view.hpp"
#include <algorithm>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <memory>
#include <numeric>
#include <stdexcept>
#include <vector>

using Clock = std::chrono::steady_clock;
static double elapsed(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}

struct Surface {
    HDC dc = CreateCompatibleDC(nullptr);
    HBITMAP bitmap = nullptr;
    HGDIOBJ previous = nullptr;
    void* pixels = nullptr;
    Surface(int w, int h) {
        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        bitmap = CreateDIBSection(dc,&info,DIB_RGB_COLORS,&pixels,nullptr,0);
        if (!dc || !bitmap) throw std::runtime_error("Could not allocate GDI surface.");
        previous = SelectObject(dc,bitmap);
    }
    ~Surface() { SelectObject(dc,previous); DeleteObject(bitmap); DeleteDC(dc); }
};

static void save_png(const Surface& surface,int w,int h,const std::filesystem::path& target) {
    Gdiplus::GdiplusStartupInput input;
    ULONG_PTR token{};
    if (Gdiplus::GdiplusStartup(&token,&input,nullptr) != Gdiplus::Ok)
        throw std::runtime_error("Could not start the Windows image encoder.");
    bool ok = false;
    {
        UINT count=0, bytes=0;
        Gdiplus::GetImageEncodersSize(&count,&bytes);
        std::vector<BYTE> storage(bytes);
        auto* list = reinterpret_cast<Gdiplus::ImageCodecInfo*>(storage.data());
        if (bytes && Gdiplus::GetImageEncoders(count,bytes,list) == Gdiplus::Ok) {
            Gdiplus::Bitmap image(w,h,4*w,PixelFormat32bppRGB,static_cast<BYTE*>(surface.pixels));
            for (UINT i=0;i<count;i++) if (wcscmp(list[i].MimeType,L"image/png")==0) {
                ok = image.Save(target.c_str(),&list[i].Clsid,nullptr) == Gdiplus::Ok;
                break;
            }
        }
    }
    Gdiplus::GdiplusShutdown(token);
    if (!ok) throw std::runtime_error("Could not save PNG.");
}

static void measure(const std::filesystem::path& vault) {
    auto start = Clock::now();
    const auto model = native_atlas::load(vault);
    double load_ms = elapsed(start);
    native_atlas::Filter filter;
    const auto defaultVisible = model.visible(filter);
    start = Clock::now();
    size_t checksum = 0;
    for (int n=0;n<100;n++) {
        filter.level = n % 4;
        const auto mask = model.visible(filter);
        checksum += std::count(mask.begin(),mask.end(),1);
    }
    double filter_ms = elapsed(start) / 100;
    filter = {};
    start = Clock::now();
    for (int n=0;n<100;n++) checksum += model.search(n%2 ? "system" : "design",filter,40).size();
    const double search_ms = elapsed(start) / 100;
    std::cout << "nodes=" <<model.nodes.size()<< " visible="<<std::count(defaultVisible.begin(),defaultVisible.end(),1)
        <<" communities="<<model.communities.size()<<" excerpts="<<model.excerptCount<<" edges="<<model.edges.size()
        <<" load_layout_ms="<<load_ms<<" mean_filter_count_ms="<<filter_ms<<" mean_search_ms="<<search_ms
        <<" check="<<checksum<<"\n";
}

static void measure_repaints(const std::filesystem::path& vault) {
    auto window = native_atlas::show(nullptr,vault,{});
    if (!window) throw std::runtime_error("Could not create the native Atlas window.");
    ShowWindow(window,SW_HIDE);
    RECT bounds{0,0,1600,960};
    AdjustWindowRectEx(&bounds,GetWindowLongW(window,GWL_STYLE),FALSE,GetWindowLongW(window,GWL_EXSTYLE));
    SetWindowPos(window,nullptr,0,0,bounds.right-bounds.left,bounds.bottom-bounds.top,
        SWP_NOACTIVATE|SWP_NOMOVE|SWP_NOZORDER);
    const auto deadline = Clock::now() + std::chrono::seconds(90);
    while (!GetPropW(window,L"IA.Brain.Atlas.Ready") && Clock::now() < deadline) {
        MSG msg;
        while (PeekMessageW(&msg,nullptr,0,0,PM_REMOVE)) { TranslateMessage(&msg); DispatchMessageW(&msg); }
        MsgWaitForMultipleObjects(0,nullptr,FALSE,20,QS_ALLINPUT);
    }
    if (reinterpret_cast<INT_PTR>(GetPropW(window,L"IA.Brain.Atlas.Ready")) != 1)
        throw std::runtime_error("The real Atlas window failed to load its graph.");
    RECT client{};
    GetClientRect(window,&client);
    Surface frame(client.right,client.bottom);
    POINT anchor{client.right/2,client.bottom/2};
    ClientToScreen(window,&anchor);
    std::vector<double> samples;
    for (int i=0;i<34;i++) {
        const auto start = Clock::now();
        SendMessageW(window,WM_MOUSEWHEEL,MAKEWPARAM(0,i%2 ? -WHEEL_DELTA : WHEEL_DELTA),
            MAKELPARAM(anchor.x,anchor.y));
        SendMessageW(window,WM_PRINTCLIENT,reinterpret_cast<WPARAM>(frame.dc),PRF_CLIENT|PRF_CHILDREN);
        GdiFlush();
        if (i>=2) samples.push_back(elapsed(start)); // Warm the two viewport sizes first.
    }
    DestroyWindow(window);
    std::sort(samples.begin(),samples.end());
    std::cout<<"zoom_repaint_frames="<<samples.size()<<" client="<<client.right<<"x"<<client.bottom
        <<" median_ms="<<samples[samples.size()/2]<<" p95_ms="<<samples[(samples.size()*95+99)/100-1]<<"\n";
}

int wmain(int argc,wchar_t** argv) {
    try {
        std::cout.precision(5);
        if (argc==3 && std::wstring(argv[1])==L"--measure") {
            measure(argv[2]); return 0;
        }
        if (argc==3 && std::wstring(argv[1])==L"--repaint") {
            measure_repaints(argv[2]); return 0;
        }
        if (argc != 4 || std::wstring(argv[1]) != L"--render")
            throw std::runtime_error("Usage: --measure VAULT, --repaint VAULT or --render VAULT NEW_PNG");
        const std::filesystem::path target(argv[3]);
        if (std::filesystem::exists(target)) throw std::runtime_error("Output already exists.");
        constexpr int width=1600, height=960;
        Surface targetImage(width,height);
        auto start = Clock::now();
        if (!native_atlas::render_preview(argv[2],targetImage.dc,width,height))
            throw std::runtime_error("Atlas renderer failed.");
        GdiFlush();
        std::cout<<"load_and_first_frame_ms="<<elapsed(start)<<"\n";
        save_png(targetImage,width,height,target);
        return 0;
    } catch (const std::exception& error) {
        std::cerr<<error.what()<<"\n"; return 1;
    }
}
