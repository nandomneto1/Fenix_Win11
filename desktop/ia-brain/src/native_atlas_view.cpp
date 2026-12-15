#include "native_atlas_view.hpp"
#include "native_atlas_model.hpp"
#include <windowsx.h>
#include <dwmapi.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <exception>
#include <memory>
#include <stdexcept>
#include <vector>
#include <utility>
#pragma comment(lib,"dwmapi.lib")
#pragma comment(lib,"gdi32.lib")

namespace native_atlas {
namespace {
constexpr wchar_t windowClass[]=L"IABrain.NativeKnowledgeAtlas";
constexpr wchar_t readyProp[]=L"IA.Brain.Atlas.Ready";
constexpr int header=64;
enum Action { Level, Notes, Sources, Ideas, Excerpts, Theme, PickCommunity, Zoom, Fit, PickNode, Open, Search, Clear, Scrollbar, Reload, ChooseResult };
struct Hit { RECT r; Action action; int value; };
struct Palette { COLORREF bg,side,top,surface,active,line,text,muted,edge,accent; };
constexpr Palette dark{RGB(22,22,25),RGB(32,32,36),RGB(39,39,43),RGB(49,49,54),RGB(61,61,70),RGB(67,67,74),RGB(240,240,244),RGB(167,168,182),RGB(64,64,76),RGB(162,156,255)};
constexpr Palette light{RGB(247,247,250),RGB(252,252,253),RGB(255,255,255),RGB(238,238,243),RGB(226,225,241),RGB(208,208,217),RGB(38,38,46),RGB(91,92,106),RGB(199,200,212),RGB(88,70,170)};
std::wstring wide(const std::string& s) {
    if(s.empty()) return {};
    int n=MultiByteToWideChar(CP_UTF8,0,s.data(),static_cast<int>(s.size()),nullptr,0);
    std::wstring result(n,0);
    MultiByteToWideChar(CP_UTF8,0,s.data(),static_cast<int>(s.size()),result.data(),n);
    return result;
}
std::string utf8(const std::wstring& s) {
    if(s.empty()) return {};
    int n=WideCharToMultiByte(CP_UTF8,0,s.data(),static_cast<int>(s.size()),nullptr,0,nullptr,nullptr);
    std::string result(n,0);
    WideCharToMultiByte(CP_UTF8,0,s.data(),static_cast<int>(s.size()),result.data(),n,nullptr,nullptr);
    return result;
}
std::wstring countText(size_t n) {
    auto s=std::to_wstring(n);
    for(int i=static_cast<int>(s.size())-3;i>0;i-=3) s.insert(i,L",");
    return s;
}
RECT rect(int x,int y,int w,int h){ return {x,y,x+w,y+h}; }
bool inside(RECT r,int x,int y){ return x>=r.left && x<r.right && y>=r.top && y<r.bottom; }
void fill(HDC dc,RECT r,COLORREF c) {
    SetDCBrushColor(dc,c); FillRect(dc,&r,(HBRUSH)GetStockObject(DC_BRUSH));
}
void outline(HDC dc,RECT r,COLORREF c) {
    SetDCBrushColor(dc,c); FrameRect(dc,&r,(HBRUSH)GetStockObject(DC_BRUSH));
}
void disk(HDC dc,int x,int y,int radius,COLORREF c) {
    SetDCBrushColor(dc,c); Ellipse(dc,x-radius,y-radius,x+radius+1,y+radius+1);
}
COLORREF rgb(uint32_t n){return RGB((n>>16)&255,(n>>8)&255,n&255);}
const wchar_t* kindName(Kind k) {
    switch(k){case Kind::Root:return L"Atlas";case Kind::Community:return L"Community";case Kind::Sub:return L"Subcommunity";case Kind::Micro:return L"Microcommunity";case Kind::Source:return L"Source record";default:return L"Note";}
}
struct Job { Model data; std::exception_ptr failure; std::atomic<bool> done{false}; };
struct LoadTask {
    std::shared_ptr<Job> job;
    std::filesystem::path vault;
    VaultAccess access;
};
// Only the UI thread submits loads and drains this group. Workers own no window objects.
PTP_CLEANUP_GROUP loadGroup = nullptr;
void CALLBACK runLoad(PTP_CALLBACK_INSTANCE, void* context) noexcept {
    std::unique_ptr<LoadTask> task(static_cast<LoadTask*>(context));
    try { task->job->data = load(task->vault,task->access); }
    catch (...) { task->job->failure = std::current_exception(); }
    task->job->done.store(true,std::memory_order_release);
}
void queueLoad(std::unique_ptr<LoadTask> task) {
    if(!loadGroup) loadGroup=CreateThreadpoolCleanupGroup();
    if(!loadGroup) throw std::runtime_error("Could not create the background Atlas loader.");
    TP_CALLBACK_ENVIRON environment;
    InitializeThreadpoolEnvironment(&environment);
    SetThreadpoolCallbackCleanupGroup(&environment,loadGroup,nullptr);
    auto* context=task.release();
    BOOL queued=TrySubmitThreadpoolCallback(runLoad,context,&environment);
    DestroyThreadpoolEnvironment(&environment);
    if(!queued){
        delete context;
        throw std::runtime_error("Could not start the background Atlas loader.");
    }
}
struct Frame {
    HDC dc=nullptr;
    HBITMAP image=nullptr;
    HGDIOBJ previous=nullptr;
    uint32_t* pixels=nullptr;
    int width=0,height=0;
    ~Frame(){ reset(); }
    void reset(){
        if(dc && previous) SelectObject(dc,previous);
        if(image) DeleteObject(image);
        if(dc) DeleteDC(dc);
        dc=nullptr; image=nullptr; previous=nullptr; pixels=nullptr;
    }
    bool resize(HDC out,int w,int h) {
        if(dc && width==w && height==h) return true;
        reset(); width=w;height=h;
        if(w<=0 || h<=0) return false;
        BITMAPINFO info{};info.bmiHeader.biSize=sizeof(BITMAPINFOHEADER);info.bmiHeader.biWidth=w;
        info.bmiHeader.biHeight=-h;info.bmiHeader.biPlanes=1;info.bmiHeader.biBitCount=32;
        info.bmiHeader.biCompression=BI_RGB;
        dc=CreateCompatibleDC(out);
        image=CreateDIBSection(out,&info,DIB_RGB_COLORS,reinterpret_cast<void**>(&pixels),nullptr,0);
        if(!dc || !image){reset();return false;}
        previous=SelectObject(dc,image);return true;
    }
};
struct State {
    HWND hwnd=nullptr,edit=nullptr;WNDPROC oldEdit=nullptr;
    std::filesystem::path vault;std::function<void(std::wstring)> openNote;
    Model model;Filter filter;VaultAccess access;std::shared_ptr<Job> job;std::wstring error,query;
    std::vector<std::wstring> labels;std::vector<unsigned char> visible;
    std::vector<int> results,related;int resultIndex=0,selected=-1,theme=1;
    size_t visibleCount=0;UINT dpi=96;
    int W=0,H=0,left=0,right=0,scroll=0,inspectorScroll=0,inspectorMax=0;
    RECT canvas{},searchRect{},communityArea{},thumb{};
    double zoom=1,cx=0,cy=0,fittedScale=1;bool fitted=false,dirty=true,drag=false,moved=false,scrollDrag=false;
    int downX=0,downY=0,scrollAtDown=0,focusGroup=-1;
    double downCX=0,downCY=0;
    std::vector<Hit> hits;std::vector<POINT> lines,ideaLines,positions;
    std::vector<DWORD> segmentSizes;
    Frame frame;HFONT fonts[4]{};HFONT editFont=nullptr;HBRUSH editBrush=nullptr;
    bool sysLight=false;
    ~State(){
        for(auto font:fonts)if(font)DeleteObject(font);
        if(editFont)DeleteObject(editFont);
        if(editBrush)DeleteObject(editBrush);
    }
    const Palette& p()const{return theme==0 || (theme==2 && sysLight)?light:dark;}
    int px(int dip)const{return MulDiv(dip,dpi,96);}
    int dp(int physical)const{return MulDiv(physical,96,dpi);}
    double scale()const{return fittedScale*zoom;}
    void invalidate(){dirty=true;if(hwnd)InvalidateRect(hwnd,nullptr,FALSE);}
    void updateTheme() {
        DWORD useLight=0,bytes=sizeof(useLight);
        sysLight=RegGetValueW(HKEY_CURRENT_USER,L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",L"AppsUseLightTheme",RRF_RT_REG_DWORD,nullptr,&useLight,&bytes)==ERROR_SUCCESS && useLight;
        if(hwnd){BOOL useDark=&p()==&dark;DwmSetWindowAttribute(hwnd,20,&useDark,sizeof(useDark));}
        if(editBrush) DeleteObject(editBrush);
        editBrush=CreateSolidBrush(p().surface);if(edit)InvalidateRect(edit,nullptr,TRUE);
        invalidate();
    }
    void setFonts() {
        const int sizes[]={13,13,16,11};const int weights[]={FW_NORMAL,FW_SEMIBOLD,FW_SEMIBOLD,FW_SEMIBOLD};
        for(int i=0;i<4;i++){
            if(fonts[i])DeleteObject(fonts[i]);
            fonts[i]=CreateFontW(-sizes[i],0,0,0,weights[i],FALSE,FALSE,FALSE,DEFAULT_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Segoe UI");
        }
        auto next=CreateFontW(-px(14),0,0,0,FW_NORMAL,FALSE,FALSE,FALSE,DEFAULT_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Segoe UI");
        if(edit) SendMessageW(edit,WM_SETFONT,reinterpret_cast<WPARAM>(next),TRUE);
        if(editFont)DeleteObject(editFont);editFont=next;
    }
    void metrics(int w,int h) {
        int newW=dp(w),newH=dp(h);if(newW==W && newH==H) return;
        W=newW;H=newH;
        left=W<800?166:std::clamp(W/7,188,234);right=W<800?160:std::clamp(W/6,204,298);
        canvas={left,header,W-right,H};
        int sw=std::clamp(W/3,120,550);
        searchRect=rect(std::max(left+8,(W-sw)/2-48),16,sw,32);
        int maxRight=W-(W<920?227:298);
        searchRect.right=std::max<LONG>(searchRect.left+52,std::min<int>(maxRight-8,searchRect.right));
        if(edit)MoveWindow(edit,px(searchRect.left+30),px(searchRect.top+6),std::max(1,px(searchRect.right-searchRect.left-37)),px(22),TRUE);
        if(fitted)fit();invalidate();
    }
    void refresh() {
        visible=model.visible(filter);visibleCount=std::count(visible.begin(),visible.end(),1);
        if(selected>=0 && !visible[selected]){selected=-1;inspectorScroll=0;}
        results=query.empty()?std::vector<int>{}:model.search(utf8(query),filter,8);resultIndex=0;
        invalidate();
    }
    void setModel(Model data) {
        model=std::move(data);labels.clear();labels.reserve(model.nodes.size());
        for(const auto& n:model.nodes)labels.push_back(wide(n.label));
        positions.resize(model.nodes.size());refresh();fit();
    }
    void fit() {
        bool first=true;double xmin=0,xmax=0,ymin=0,ymax=0;
        for(size_t i=0;i<model.nodes.size();i++)if(visible[i]){
            const auto& n=model.nodes[i];if(first){xmin=xmax=n.x;ymin=ymax=n.y;first=false;}
            else{xmin=std::min<double>(xmin,n.x);xmax=std::max<double>(xmax,n.x);ymin=std::min<double>(ymin,n.y);ymax=std::max<double>(ymax,n.y);}
        }
        cx=(xmin+xmax)/2;cy=(ymin+ymax)/2;zoom=1;
        double cw=std::max(20L,canvas.right-canvas.left-95),ch=std::max(20L,canvas.bottom-canvas.top-94);
        fittedScale=std::min(cw/std::max(xmax-xmin,1.),ch/std::max(ymax-ymin,1.));
        fitted=true;invalidate();
    }
    void zoomAt(double factor,int x,int y){
        double sx=(canvas.left+canvas.right)*.5,sy=(canvas.top+canvas.bottom)*.5;
        double old=scale(); zoom=std::clamp(zoom*factor,.09,120.);
        cx+=(x-sx)*(1./old-1./scale());cy+=(y-sy)*(1./old-1./scale());
        fitted=false;invalidate();
    }
    void selectNode(int i,bool center=false) {
        if(i<0 || size_t(i)>=model.nodes.size())return;
        selected=i;inspectorScroll=0;related.clear();
        for(const auto& e:model.edges){if(e.from==i)related.push_back(e.to);else if(e.to==i)related.push_back(e.from);}
        std::sort(related.begin(),related.end(),[&](int a,int b){return labels[a]==labels[b]?a<b:labels[a]<labels[b];});
        related.erase(std::unique(related.begin(),related.end()),related.end());
        if(center){cx=model.nodes[i].x;cy=model.nodes[i].y;zoom=std::max(zoom,2.5);fitted=false;}
        invalidate();
    }
    void openSelected(){
        if(selected<0 || model.nodes[selected].path.empty() || !openNote)return;
        auto cb=openNote;auto path=wide(model.nodes[selected].path);
        cb(std::move(path));
    }
    COLORREF nodeColor(int i)const{
        const auto& n=model.nodes[i]; if(n.kind==Kind::Root)return RGB(207,72,239);
        if(n.community>=0 && size_t(n.community)<model.communities.size())return rgb(model.communities[n.community].rgb);
        return p().accent;
    }
    void text(HDC dc,const std::wstring& s,RECT r,int font,COLORREF color,UINT flags=DT_SINGLELINE|DT_VCENTER|DT_END_ELLIPSIS) {
        SelectObject(dc,fonts[font]); SetTextColor(dc,color); DrawTextW(dc,s.c_str(),static_cast<int>(s.size()),&r,flags|DT_NOPREFIX);
    }
    int textWidth(HDC dc,const std::wstring& label,int font) const {
        SelectObject(dc,fonts[font]);
        RECT bounds{};
        DrawTextW(dc,label.c_str(),static_cast<int>(label.size()),&bounds,DT_SINGLELINE|DT_NOPREFIX|DT_CALCRECT);
        return bounds.right-bounds.left;
    }
    void action(RECT r,Action a,int val=0){hits.push_back({r,a,val});}
    void button(HDC dc,RECT r,const std::wstring& label,Action a,int v,bool active=false){
        fill(dc,r,active?p().active:p().surface);text(dc,label,r,1,active?p().text:p().muted,DT_CENTER|DT_SINGLELINE|DT_VCENTER);action(r,a,v);
    }
    void check(HDC dc,int y,const wchar_t* label,Action a,bool value) {
        auto box=rect(17,y+5,13,13);if(value){fill(dc,box,p().accent);text(dc,L"✓",box,3,RGB(25,25,30),DT_CENTER|DT_VCENTER|DT_SINGLELINE);}
        else outline(dc,box,p().muted);
        text(dc,label,rect(40,y,left-45,24),0,p().text);action(rect(9,y,left-20,24),a);
    }
    void toolbar(HDC dc){
        fill(dc,rect(0,0,W,header),p().top);fill(dc,rect(0,header-1,W,1),p().line);
        text(dc,L"Knowledge Atlas",rect(16,6,210,25),2,p().text);
        auto counts=countText(visibleCount)+L" visible · "+countText(model.nodes.size())+L" total · "+countText(model.communities.size())+L" communities";
        text(dc,counts,rect(16,31,searchRect.left-22,21),0,p().muted);
        fill(dc,searchRect,p().surface);outline(dc,searchRect,p().line);
        int sx=searchRect.left+15,sy=searchRect.top+14;
        SelectObject(dc,GetStockObject(NULL_BRUSH));SelectObject(dc,GetStockObject(DC_PEN));SetDCPenColor(dc,p().muted);
        Ellipse(dc,sx-5,sy-5,sx+5,sy+5);MoveToEx(dc,sx+3,sy+3,nullptr);LineTo(dc,sx+8,sy+8);
        SelectObject(dc,GetStockObject(DC_BRUSH));SelectObject(dc,GetStockObject(NULL_PEN));
        text(dc,query.empty()?L"Search notes and topics  (Ctrl+K)":query,rect(searchRect.left+30,searchRect.top,searchRect.right-searchRect.left-35,32),0,query.empty()?p().muted:p().text);
        action(searchRect,Search);
        int tw=W<920?35:43, end=W-12,tx=end-3*tw;
        const wchar_t* names[]={L"Light",L"Dark",L"Auto"};
        for(int i=0;i<3;i++)button(dc,rect(tx+tw*i,18,tw-1,28),names[i],Theme,i,theme==i);
        const int available=tx-static_cast<int>(searchRect.right)-17;
        const std::wstring indicator=filter.excerpts?L"▾ ":L"▸ ";
        const auto count=L"("+countText(model.excerptCount)+L")";
        for(const wchar_t* prefix:{L"Technical Excerpts ",L"Excerpts ",L""}){
            auto label=indicator+prefix+count;
            const int width=textWidth(dc,label,1)+14;
            if(width<=available){button(dc,rect(tx-width-8,18,width,28),label,Excerpts,0,filter.excerpts);break;}
        }
    }
    void sidebar(HDC dc){
        fill(dc,rect(0,header,left,H-header),p().side); fill(dc,rect(left-1,header,1,H-header),p().line);
        int y=header+15;
        text(dc,L"Levels",rect(16,y,left-32,18),3,p().muted); y+=23;
        const wchar_t* levels[]={L"Comm",L"Sub",L"Micro",L"All"};int lw=(left-32)/4;
        for(int i=0;i<4;i++)button(dc,rect(16+i*lw,y,lw-1,26),levels[i],Level,i,filter.level==i);
        y+=39;text(dc,L"Show",rect(16,y,left-32,18),3,p().muted);y+=23;
        check(dc,y,L"Notes",Notes,filter.notes);y+=25;check(dc,y,L"Source records",Sources,filter.sources);y+=25;
        check(dc,y,L"Idea links between notes",Ideas,filter.ideas);y+=39;
        const int headingWidth=left-32;
        const wchar_t* countHeading=L"Notes + records";
        if(textWidth(dc,L"Communities",3)+8+textWidth(dc,countHeading,3)>headingWidth)countHeading=L"Total";
        const auto headings=rect(16,y,headingWidth,17);
        text(dc,L"Communities",headings,3,p().muted);
        text(dc,countHeading,headings,3,p().muted,DT_RIGHT|DT_VCENTER|DT_SINGLELINE);y+=23;
        communityArea={0,y,left-3,H};int row=26,total=static_cast<int>(model.communities.size())+1;
        int maxScroll=std::max(0,total*row-(H-y));scroll=std::clamp(scroll,0,maxScroll);
        int mark=SaveDC(dc);IntersectClipRect(dc,0,y,left,H);
        for(int j=scroll/row;j<total;j++){
            int top=y+j*row-scroll;if(top>=H)break;int g=j-1;bool all=g<0;
            auto r=rect(7,top,left-17,row-1);
            if(filter.community==g)fill(dc,r,p().active);
            disk(dc,19,top+12,all?3:4,all?p().muted:rgb(model.communities[g].rgb));
            text(dc,all?L"All communities":wide(model.communities[g].label),rect(31,top,left-86,row-1),filter.community==g?1:0,p().text);
            size_t count=all?0:model.communities[g].count;
            if(all)for(const auto& c:model.communities)count+=c.count;
            text(dc,countText(count),rect(left-58,top,39,row-1),0,p().muted,DT_RIGHT|DT_VCENTER|DT_SINGLELINE);
            r.top=std::max<LONG>(r.top,y);action(r,PickCommunity,g);
        }
        RestoreDC(dc,mark);
        thumb={};if(maxScroll>0 && H>y+20){
            int track=H-y;int th=std::max(24,track*track/(total*row));int ty=y+scroll*(track-th)/maxScroll;
            thumb=rect(left-7,ty,4,th);fill(dc,thumb,p().line);action(rect(left-12,ty,12,th),Scrollbar);
        }
    }
    void graph(HDC dc) {
        fill(dc,canvas,p().bg);
        if(canvas.right<=canvas.left || canvas.bottom<=canvas.top)return;
        int mark=SaveDC(dc);IntersectClipRect(dc,canvas.left,canvas.top,canvas.right,canvas.bottom);
        double sx=(canvas.left+canvas.right)*.5,sy=(canvas.top+canvas.bottom)*.5;
        for(size_t i=0;i<positions.size();i++)if(visible[i]){
            const auto& n=model.nodes[i];positions[i]={static_cast<LONG>(std::clamp((n.x-cx)*scale()+sx,-1e7,1e7)),static_cast<LONG>(std::clamp((n.y-cy)*scale()+sy,-1e7,1e7))};
        }
        lines.clear();ideaLines.clear();
        for(const auto& e:model.edges) {
            if((e.idea && !filter.ideas) || !visible[e.from] || !visible[e.to])continue;
            POINT a=positions[e.from],b=positions[e.to];
            if(std::max(a.x,b.x)<canvas.left || std::min(a.x,b.x)>canvas.right || std::max(a.y,b.y)<canvas.top || std::min(a.y,b.y)>canvas.bottom)continue;
            if(a.x==b.x && a.y==b.y)continue;
            auto& pts=e.idea?ideaLines:lines;pts.push_back(a);pts.push_back(b);
        }
        SelectObject(dc,GetStockObject(DC_PEN));SetDCPenColor(dc,p().edge);
        size_t pairs=std::max(lines.size(),ideaLines.size())/2;
        if(segmentSizes.size()<pairs)segmentSizes.resize(pairs,2);
        if(!lines.empty())PolyPolyline(dc,lines.data(),segmentSizes.data(),static_cast<DWORD>(lines.size()/2));
        if(!ideaLines.empty()){
            SetDCPenColor(dc,p().muted);PolyPolyline(dc,ideaLines.data(),segmentSizes.data(),static_cast<DWORD>(ideaLines.size()/2));
        }
        GdiFlush();
        const int minX=std::max(0,px(canvas.left)),maxX=std::min(frame.width,px(canvas.right)),minY=std::max(0,px(canvas.top)),maxY=std::min(frame.height,px(canvas.bottom));
        auto dot=[&](int i,double logicalRadius,COLORREF color) {
            const POINT pt=positions[i];
            if(!inside({canvas.left-28,canvas.top-28,canvas.right+28,canvas.bottom+28},pt.x,pt.y))return;
            const int x=px(pt.x),y=px(pt.y);const double radius=logicalRadius*dpi/96.;
            int rad=static_cast<int>(std::ceil(radius+.5));const int r=GetRValue(color),g=GetGValue(color),b=GetBValue(color);
            const uint32_t solid=(r<<16)|(g<<8)|b;
            for(int yy=std::max(minY,y-rad);yy<std::min(maxY,y+rad+1);yy++){
                auto row=frame.pixels+static_cast<size_t>(yy)*frame.width;
                int dy=yy-y;
                for(int xx=std::max(minX,x-rad);xx<std::min(maxX,x+rad+1);xx++){
                    int dx=xx-x;double d2=double(dx*dx+dy*dy);
                    if(d2<(radius-.45)*(radius-.45)){row[xx]=solid;continue;}
                    if(d2>=(radius+.55)*(radius+.55))continue;
                    double a=std::clamp(radius+.55-std::sqrt(d2),0.,1.);auto old=row[xx];
                    auto blend=[&](int src,int dst){return uint32_t(dst+(src-dst)*a);};
                    row[xx]=(blend(r,(old>>16)&255)<<16)|(blend(g,(old>>8)&255)<<8)|blend(b,old&255);
                }
            }
        };
        static constexpr double sizes[]={13,5.8,3.4,2.5,1.65,1.4};
        static constexpr double overviewSizes[]={13,5.8,2.45,1.55,.95,.8};
        const double overview=visibleCount>1500 ? std::clamp(2.-zoom,0.,1.) : 0.;
        double sizeFactor=std::clamp(std::pow(zoom,.30),.65,2.2);
        for(int layer=5;layer>=0;--layer){
            const double radius=std::lerp(sizes[layer],overviewSizes[layer],overview)*sizeFactor;
            for(size_t i=0;i<positions.size();i++)if(visible[i] && static_cast<int>(model.nodes[i].kind)==layer){
                auto c=nodeColor(static_cast<int>(i));
                if(layer>=static_cast<int>(Kind::Note) && overview>0.){
                    const auto bg=p().bg;
                    const auto mix=[&](int a,int b){return static_cast<int>(a+(b-a)*(.34*overview));};
                    c=RGB(mix(GetRValue(c),GetRValue(bg)),mix(GetGValue(c),GetGValue(bg)),mix(GetBValue(c),GetBValue(bg)));
                }
                dot(static_cast<int>(i),radius,c);
            }
        }
        if(selected>=0 && visible[selected]){
            double r=sizes[static_cast<int>(model.nodes[selected].kind)]*sizeFactor;
            dot(selected,r+3,p().text);dot(selected,r+1,p().bg);dot(selected,r,nodeColor(selected));
        }
        std::vector<RECT> used;used.reserve(100);
        auto label=[&](int i,bool priority){
            POINT pt=positions[i];if(!inside(canvas,pt.x,pt.y))return;
            auto kind=model.nodes[i].kind;
            bool large=kind==Kind::Root;int radius=static_cast<int>(sizes[static_cast<int>(kind)]*sizeFactor);
            auto name=labels[i];if(name.size()>30) name=name.substr(0,29)+L"…";
            SelectObject(dc,fonts[large?1:3]);SIZE extent{};GetTextExtentPoint32W(dc,name.c_str(),static_cast<int>(name.size()),&extent);
            int x=pt.x+radius+4;if(x+extent.cx>=canvas.right-4 && pt.x-extent.cx-radius-4>canvas.left)x=pt.x-extent.cx-radius-4;
            auto r=rect(x,pt.y-9,extent.cx+2,18);
            RECT overlap{};
            if(!priority && std::any_of(used.begin(),used.end(),[&](const RECT& box){return IntersectRect(&overlap,&box,&r)!=FALSE;}))return;
            used.push_back(r);text(dc,name,r,large?1:3,p().text);
        };
        if(selected>=0 && visible[selected])label(selected,true);
        for(int k=0;k<6 && used.size()<220;k++){
            if(k>=2 && visibleCount>95 && zoom<(k==2?2.3:k==3?4.:8.))break;
            for(size_t i=0;i<positions.size() && used.size()<220;i++)
                if(visible[i] && selected!=static_cast<int>(i) && static_cast<int>(model.nodes[i].kind)==k)label(static_cast<int>(i),false);
        }
        if(visibleCount==0 || !error.empty()) {
            RECT r=rect(canvas.left+24,header+(H-header)/2-38,canvas.right-canvas.left-48,76);
            text(dc,job?L"Loading Knowledge Atlas…":!error.empty()?error:L"No nodes match these filters.",r,1,p().muted,DT_WORDBREAK|DT_CENTER);
        }
        int tx=canvas.right-43,ty=canvas.bottom-108;
        button(dc,rect(tx,ty,31,29),L"+",Zoom,1);button(dc,rect(tx,ty+32,31,29),L"−",Zoom,-1);
        button(dc,rect(tx,ty+64,31,29),L"Fit",Fit,0);
        RestoreDC(dc,mark);
    }
    int wrapped(HDC dc,const std::wstring& s,int x,int y,int width,int font,COLORREF color) {
        if(s.empty())return y;
        RECT r=rect(x,y,width,0);SelectObject(dc,fonts[font]);DrawTextW(dc,s.c_str(),static_cast<int>(s.size()),&r,DT_WORDBREAK|DT_CALCRECT|DT_NOPREFIX|DT_EDITCONTROL);
        text(dc,s,r,font,color,DT_WORDBREAK|DT_EDITCONTROL);return r.bottom;
    }
    void inspector(HDC dc){
        int x=canvas.right;fill(dc,rect(x,header,right,H-header),p().side);fill(dc,rect(x,header,1,H-header),p().line);
        auto title=rect(x+18,header+14,right-85,20);text(dc,L"Node details",title,1,p().text);
        auto reload=rect(W-70,header+12,56,24);button(dc,reload,L"Reload",Reload,0);
        int top=header+55,w=right-36;
        if(selected<0){wrapped(dc,L"Select a node to see its details and open its note.",x+18,top,w,0,p().muted);inspectorMax=0;return;}
        auto mark=SaveDC(dc);IntersectClipRect(dc,x+1,top,W,H);
        const auto& n=model.nodes[selected];int y=top-inspectorScroll;
        text(dc,kindName(n.kind),rect(x+18,y,w,17),3,nodeColor(selected));y+=24;
        y=wrapped(dc,labels[selected],x+18,y,w,2,p().text)+14;
        if(!n.description.empty())y=wrapped(dc,wide(n.description.substr(0,2100)),x+18,y,w,0,p().muted)+14;
        if(!n.path.empty()){
            y=wrapped(dc,wide(n.path),x+18,y,w,0,p().muted)+12;
            auto open=rect(x+18,y,w,29);fill(dc,open,p().active);text(dc,L"Open note",open,1,p().text,DT_CENTER|DT_VCENTER|DT_SINGLELINE);
            open.top=std::max<LONG>(top,open.top);action(open,Open);y+=45;
        }
        if(!related.empty()){
            text(dc,L"Connected nodes  ·  "+countText(related.size()),rect(x+18,y,w,20),1,p().muted);y+=26;
            for(int idx:related){
                if(y+26>top && y<H){
                    disk(dc,x+22,y+12,3,nodeColor(idx));
                    text(dc,labels[idx],rect(x+34,y,w-18,25),0,p().text);
                    auto row=rect(x+12,y,w+12,25);row.top=std::max<LONG>(top,row.top);action(row,PickNode,idx);
                }
                y+=26;
            }
        }
        inspectorMax=std::max(0,y+inspectorScroll+12-H);RestoreDC(dc,mark);
    }
    void paint(HDC out,int width,int height) {
        metrics(width,height);
        if(!frame.dc || frame.width!=width || frame.height!=height)dirty=true;
        if(!frame.resize(out,width,height))return;
        auto dc=frame.dc;
        if(dirty) {
            int mark=SaveDC(dc);
            SetMapMode(dc,MM_ANISOTROPIC);SetWindowExtEx(dc,96,96,nullptr);SetViewportExtEx(dc,dpi,dpi,nullptr);
            SetBkMode(dc,TRANSPARENT);SelectObject(dc,GetStockObject(DC_BRUSH));SelectObject(dc,GetStockObject(NULL_PEN));
            hits.clear();toolbar(dc);sidebar(dc);graph(dc);inspector(dc);
            if(!query.empty()) {
                int rows=std::max(1,static_cast<int>(results.size()));
                auto panel=rect(searchRect.left,searchRect.bottom+3,searchRect.right-searchRect.left,rows*29+8);
                fill(dc,panel,p().side);outline(dc,panel,p().line);
                if(results.empty())text(dc,L"No matching notes or topics",rect(panel.left+12,panel.top+3,panel.right-panel.left-20,29),0,p().muted);
                for(int j=0;j<static_cast<int>(results.size());j++){
                    auto row=rect(panel.left+3,panel.top+4+j*29,panel.right-panel.left-6,28);int id=results[j];
                    if(resultIndex==j)fill(dc,row,p().active);disk(dc,row.left+12,row.top+14,4,nodeColor(id));
                    text(dc,labels[id],rect(row.left+24,row.top,row.right-row.left-30,28),0,p().text);action(row,ChooseResult,id);
                }
            }
            if(hwnd && GetFocus()==hwnd && focusGroup>=0 && focusGroup<static_cast<int>(hits.size()))
                outline(dc,hits[focusGroup].r,p().accent);
            RestoreDC(dc,mark);dirty=false;
        }
        BitBlt(out,0,0,width,height,dc,0,0,SRCCOPY);
    }
    void startLoad(){
        if(job)return;
        auto todo=std::make_shared<Job>();
        if(!SetTimer(hwnd,1,30,nullptr))throw std::runtime_error("Could not start the Atlas loading timer.");
        try { queueLoad(std::make_unique<LoadTask>(LoadTask{todo,vault,access})); }
        catch (...) { KillTimer(hwnd,1);throw; }
        job=std::move(todo);error.clear();RemovePropW(hwnd,readyProp);invalidate();
    }
    void finishLoad(){
        if(!job || !job->done.load(std::memory_order_acquire))return;
        auto done=std::move(job);KillTimer(hwnd,1);
        if(done->failure){
            try { std::rethrow_exception(done->failure); }
            catch(const std::exception& e){error=wide(e.what());}
            catch(...){error=L"Could not read the Atlas for this vault.";}
        }else{
            selected=-1;related.clear();results.clear();hits.clear();focusGroup=-1;
            filter.community=-1;inspectorScroll=0;setModel(std::move(done->data));
        }
        SetPropW(hwnd,readyProp,reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(error.empty()?1:2)));invalidate();
    }
    void clearSearch(){if(edit)SetWindowTextW(edit,L"");query.clear();results.clear();resultIndex=0;invalidate();}
    void nextControl(bool backwards) {
        int count=static_cast<int>(hits.size());
        if(!count)return;
        for(int i=0;i<count;i++){
            focusGroup=(focusGroup+(backwards?-1:1)+count)%count;
            if(hits[focusGroup].action!=Scrollbar && hits[focusGroup].r.bottom>hits[focusGroup].r.top)break;
        }
        if(hits[focusGroup].action==Search)SetFocus(edit);else SetFocus(hwnd);
        invalidate();
    }
    void choose(int i){
        if(i<0 || size_t(i)>=model.nodes.size())return;
        auto n=model.nodes[i];if(!visible[i]){
            filter.community=-1;filter.level=3;filter.notes=true;filter.sources=true;if(n.excerpt)filter.excerpts=true;
            refresh();
        }
        clearSearch();selectNode(i,true);SetFocus(hwnd);
    }
    void activate(Hit hit) {
        switch(hit.action){
        case Level:filter.level=hit.value;refresh();break;
        case Notes:filter.notes=!filter.notes;refresh();break;
        case Sources:filter.sources=!filter.sources;refresh();break;
        case Ideas:filter.ideas=!filter.ideas;refresh();break;
        case Excerpts:filter.excerpts=!filter.excerpts;refresh();if(fitted)fit();break;
        case Theme:theme=hit.value;updateTheme();break;
        case PickCommunity:filter.community=hit.value;refresh();fit();if(hit.value>=0)selectNode(model.communities[hit.value].node);break;
        case PickNode:case ChooseResult:choose(hit.value);break;
        case Fit:fit();break;
        case Zoom:zoomAt(hit.value>0?1.4:1/1.4,(canvas.right+canvas.left)/2,(H+header)/2);break;
        case Search:if(edit)SetFocus(edit);break;
        case Open:openSelected();break;
        case Clear:selected=-1;invalidate();break;
        case Reload:startLoad();break;
        case Scrollbar:break;
        }
    }
    int nodeAt(int x,int y)const{
        int best=-1;double dist=65;
        for(size_t i=0;i<positions.size();i++)if(visible[i]){
            double dx=x-positions[i].x,dy=y-positions[i].y,d=dx*dx+dy*dy;
            if(model.nodes[i].kind==Kind::Root && d<159)return static_cast<int>(i);
            if(d<dist){best=static_cast<int>(i);dist=d;}
        }
        return best;
    }
};

LRESULT CALLBACK searchProc(HWND edit,UINT msg,WPARAM key,LPARAM data){
    auto* s=reinterpret_cast<State*>(GetWindowLongPtrW(GetParent(edit),GWLP_USERDATA));
    if(!s)return DefWindowProcW(edit,msg,key,data);
    if(msg==WM_KEYDOWN){
        if(key==VK_ESCAPE){s->clearSearch();SetFocus(s->hwnd);return 0;}
        if(key==VK_RETURN){if(!s->results.empty())s->choose(s->results[s->resultIndex]);return 0;}
        if(key==VK_DOWN || key==VK_UP){
            if(!s->results.empty()){s->resultIndex=std::clamp(s->resultIndex+(key==VK_DOWN?1:-1),0,static_cast<int>(s->results.size())-1);s->invalidate();}
            return 0;
        }
        if(key==VK_TAB){s->focusGroup=0;s->nextControl((GetKeyState(VK_SHIFT)&0x8000)!=0);return 0;}
        if(key==VK_F5){s->startLoad();return 0;}
    }
    if(msg==WM_CHAR && (key==VK_RETURN || key==VK_ESCAPE || key==VK_TAB))return 0;
    return CallWindowProcW(s->oldEdit,edit,msg,key,data);
}

LRESULT dispatch(State& s,HWND h,UINT msg,WPARAM wp,LPARAM lp) {
    auto mouse=[&](){return POINT{s.dp(GET_X_LPARAM(lp)),s.dp(GET_Y_LPARAM(lp))};};
    switch(msg){
    case WM_CREATE:{
        s.dpi=GetDpiForWindow(h);s.edit=CreateWindowExW(0,L"EDIT",L"",WS_CHILD|WS_VISIBLE|WS_TABSTOP|ES_AUTOHSCROLL,
            0,0,0,0,h,reinterpret_cast<HMENU>(101),GetModuleHandleW(nullptr),nullptr);
        if(!s.edit)return -1;
        s.oldEdit=reinterpret_cast<WNDPROC>(SetWindowLongPtrW(s.edit,GWLP_WNDPROC,reinterpret_cast<LONG_PTR>(searchProc)));
        SendMessageW(s.edit,EM_SETLIMITTEXT,256,0);
        SendMessageW(s.edit,0x1501,TRUE,reinterpret_cast<LPARAM>(L"Search notes and topics  (Ctrl+K)"));
        SetWindowTextW(s.edit,L"");
        s.setFonts();s.updateTheme();s.startLoad();return 0;
    }
    case WM_TIMER:if(wp==1){s.finishLoad();return 0;}break;
    case WM_SETFOCUS:case WM_KILLFOCUS:s.invalidate();return 0;
    case WM_SETTINGCHANGE:s.updateTheme();return 0;
    case WM_CTLCOLOREDIT:
        if(reinterpret_cast<HWND>(lp)==s.edit){
            auto dc=reinterpret_cast<HDC>(wp);SetTextColor(dc,s.p().text);SetBkColor(dc,s.p().surface);return reinterpret_cast<LRESULT>(s.editBrush);
        }break;
    case WM_COMMAND:if(reinterpret_cast<HWND>(lp)==s.edit && HIWORD(wp)==EN_CHANGE){
        wchar_t buffer[257]{};GetWindowTextW(s.edit,buffer,257);s.query=buffer;
        s.results=s.query.empty()?std::vector<int>{}:s.model.search(utf8(s.query),s.filter,8);s.resultIndex=0;s.invalidate();return 0;
    }break;
    case WM_DPICHANGED:{s.dpi=HIWORD(wp);s.setFonts();s.W=0;
        auto r=reinterpret_cast<RECT*>(lp);SetWindowPos(h,nullptr,r->left,r->top,r->right-r->left,r->bottom-r->top,SWP_NOZORDER|SWP_NOACTIVATE);
        RECT c{};GetClientRect(h,&c);s.metrics(c.right,c.bottom);return 0;}
    case WM_GETMINMAXINFO:{auto mm=reinterpret_cast<MINMAXINFO*>(lp);mm->ptMinTrackSize={s.px(700),s.px(448)};return 0;}
    case WM_SIZE:if(wp!=SIZE_MINIMIZED)s.metrics(LOWORD(lp),HIWORD(lp));return 0;
    case WM_ERASEBKGND:return TRUE;
    case WM_PAINT:{PAINTSTRUCT ps{};auto dc=BeginPaint(h,&ps);RECT r{};GetClientRect(h,&r);
        try{s.paint(dc,r.right,r.bottom);}catch(...){EndPaint(h,&ps);throw;}
        EndPaint(h,&ps);return 0;}
    case WM_PRINTCLIENT:{RECT r{};GetClientRect(h,&r);s.paint(reinterpret_cast<HDC>(wp),r.right,r.bottom);return 1;}
    case WM_LBUTTONDOWN:
    case WM_LBUTTONDBLCLK:{
        auto pt=mouse();s.downX=pt.x;s.downY=pt.y;s.focusGroup=-1;
        for(auto it=s.hits.rbegin();it!=s.hits.rend();++it)if(inside(it->r,pt.x,pt.y)){
            auto hit=*it;
            if(hit.action==Scrollbar){s.scrollDrag=true;s.scrollAtDown=s.scroll;SetCapture(h);}
            else {if(hit.action!=Search)SetFocus(h);s.activate(hit);}
            return 0;
        }
        if(!s.query.empty())s.clearSearch();
        SetFocus(h);if(inside(s.canvas,pt.x,pt.y)){
            if(msg==WM_LBUTTONDBLCLK){
                int n=s.nodeAt(pt.x,pt.y);
                if(n>=0){s.selectNode(n);if(!s.model.nodes[n].path.empty())s.openSelected();
                    else{s.cx=s.model.nodes[n].x;s.cy=s.model.nodes[n].y;s.zoom=std::min(120.,s.zoom*1.65);s.fitted=false;s.invalidate();}}
                return 0;
            }
            s.drag=true;s.moved=false;s.downCX=s.cx;s.downCY=s.cy;SetCapture(h);
        }return 0;
    }
    case WM_MOUSEMOVE:{
        auto pt=mouse();
        if(s.scrollDrag){int track=s.H-s.communityArea.top,travel=std::max(1,track-static_cast<int>(s.thumb.bottom-s.thumb.top));
            s.scroll=s.scrollAtDown+(pt.y-s.downY)*(26*(static_cast<int>(s.model.communities.size())+1)-track)/travel;s.invalidate();}
        else if(s.drag){
            int dx=pt.x-s.downX,dy=pt.y-s.downY;if(std::abs(dx)+std::abs(dy)>3)s.moved=true;
            if(s.moved){s.cx=s.downCX-dx/s.scale();s.cy=s.downCY-dy/s.scale();s.fitted=false;s.invalidate();}
        }return 0;
    }
    case WM_LBUTTONUP:{
        auto pt=mouse();
        if(s.drag && !s.moved && inside(s.canvas,pt.x,pt.y)){
            int n=s.nodeAt(pt.x,pt.y);if(n>=0)s.selectNode(n);else{s.selected=-1;s.invalidate();}
        }
        s.drag=s.scrollDrag=false;if(GetCapture()==h)ReleaseCapture();return 0;
    }
    case WM_CAPTURECHANGED:s.drag=s.scrollDrag=false;return 0;
    case WM_MOUSEWHEEL:{
        POINT pt{GET_X_LPARAM(lp),GET_Y_LPARAM(lp)};ScreenToClient(h,&pt);pt={s.dp(pt.x),s.dp(pt.y)};
        double steps=GET_WHEEL_DELTA_WPARAM(wp)/120.;
        if(pt.x<s.left){s.scroll-=static_cast<int>(steps*78);s.invalidate();}
        else if(pt.x>=s.canvas.right){s.inspectorScroll=std::clamp(s.inspectorScroll-static_cast<int>(steps*72),0,s.inspectorMax);s.invalidate();}
        else if(inside(s.canvas,pt.x,pt.y))s.zoomAt(std::pow(1.23,steps),pt.x,pt.y);
        return 0;
    }
    case WM_KEYDOWN:{
        bool ctrl=(GetKeyState(VK_CONTROL)&0x8000)!=0;
        if((wp=='K' && ctrl) || wp==VK_F3){SetFocus(s.edit);SendMessageW(s.edit,EM_SETSEL,0,-1);return 0;}
        if(wp==VK_TAB){s.nextControl((GetKeyState(VK_SHIFT)&0x8000)!=0);return 0;}
        if(wp==VK_F5){s.startLoad();return 0;}
        if(wp==VK_ESCAPE){if(!s.query.empty())s.clearSearch();else DestroyWindow(h);return 0;}
        if(wp==VK_RETURN || wp==VK_SPACE){
            if(s.focusGroup>=0 && s.focusGroup<static_cast<int>(s.hits.size()))s.activate(s.hits[s.focusGroup]);
            else if(wp==VK_RETURN)s.openSelected();
            return 0;
        }
        if(wp==VK_HOME || wp=='0'){s.fit();return 0;}
        if(wp==VK_ADD || wp==VK_OEM_PLUS || wp==VK_SUBTRACT || wp==VK_OEM_MINUS){
            s.zoomAt(wp==VK_ADD || wp==VK_OEM_PLUS?1.4:1/1.4,(s.canvas.left+s.canvas.right)/2,(header+s.H)/2);return 0;}
        if(wp>=VK_LEFT && wp<=VK_DOWN){
            double pan=64/s.scale();if(wp==VK_LEFT)s.cx-=pan;if(wp==VK_RIGHT)s.cx+=pan;
            if(wp==VK_UP)s.cy-=pan;if(wp==VK_DOWN)s.cy+=pan;s.fitted=false;s.invalidate();return 0;}
        break;
    }
    case WM_CLOSE:DestroyWindow(h);return 0;
    case WM_NCDESTROY:
        SetWindowLongPtrW(h,GWLP_USERDATA,0);RemovePropW(h,readyProp);delete &s;return DefWindowProcW(h,msg,wp,lp);
    }
    return DefWindowProcW(h,msg,wp,lp);
}
LRESULT CALLBACK windowProc(HWND hwnd,UINT msg,WPARAM wp,LPARAM lp){
    auto* s=reinterpret_cast<State*>(GetWindowLongPtrW(hwnd,GWLP_USERDATA));
    if(msg==WM_NCCREATE){
        auto init=reinterpret_cast<CREATESTRUCTW*>(lp);
        s=static_cast<std::unique_ptr<State>*>(init->lpCreateParams)->release();
        s->hwnd=hwnd;SetWindowLongPtrW(hwnd,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(s));
    }
    if(!s)return DefWindowProcW(hwnd,msg,wp,lp);
    try{return dispatch(*s,hwnd,msg,wp,lp);}
    catch(const std::exception& e){s->error=wide(e.what());if(msg!=WM_PAINT)s->invalidate();return msg==WM_CREATE?-1:0;}
}
} // namespace

void finish_loads() noexcept {
    if(!loadGroup)return;
    CloseThreadpoolCleanupGroupMembers(loadGroup,FALSE,nullptr);
    CloseThreadpoolCleanupGroup(loadGroup);
    loadGroup=nullptr;
}

HWND show(HWND owner,const std::filesystem::path& vault,std::function<void(std::wstring)> openNote,VaultAccess access) {
    const auto instance=GetModuleHandleW(nullptr);
    WNDCLASSEXW wc{sizeof(wc)};wc.style=CS_DBLCLKS;wc.lpfnWndProc=windowProc;wc.hInstance=instance;
    wc.hCursor=LoadCursorW(nullptr,IDC_ARROW);wc.hIcon=LoadIconW(instance,MAKEINTRESOURCEW(101));wc.lpszClassName=windowClass;
    if(!RegisterClassExW(&wc) && GetLastError()!=ERROR_CLASS_ALREADY_EXISTS)return nullptr;
    auto state=std::make_unique<State>();state->vault=vault;state->openNote=std::move(openNote);state->access=std::move(access);
    MONITORINFO mon{sizeof(mon)};GetMonitorInfoW(MonitorFromWindow(owner,MONITOR_DEFAULTTOPRIMARY),&mon);
    auto r=mon.rcWork;int w=r.right-r.left,h=r.bottom-r.top;
    HWND hwnd=CreateWindowExW(0,windowClass,L"Knowledge Atlas · IA Brain",WS_OVERLAPPEDWINDOW|WS_CLIPCHILDREN,
        r.left+w/20,r.top+h/20,w*9/10,h*9/10,owner,nullptr,instance,&state);
    if(hwnd){ShowWindow(hwnd,SW_SHOWNORMAL);UpdateWindow(hwnd);}return hwnd;
}
bool render_preview(const std::filesystem::path& vault,HDC target,int width,int height) {
    if(!target || width<1 || height<1)return false;
    try{State s;s.vault=vault;s.metrics(width,height);s.setFonts();s.setModel(load(vault));s.paint(target,width,height);GdiFlush();return s.frame.dc!=nullptr;}
    catch(...){return false;}
}
} // namespace native_atlas
