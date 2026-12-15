#pragma once
#include <windows.h>
#include <filesystem>
#include <stdexcept>

namespace brain::storage {
// The Microsoft Cloud Files tag family is not a name-surrogate link. A
// hydrated cloud file may retain its tag for its entire lifetime.
enum class Availability { local, needsDownload, blocked };
constexpr Availability classify(DWORD attributes, DWORD tag) {
    if (attributes == INVALID_FILE_ATTRIBUTES) return Availability::blocked;
    if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
        (tag & ~static_cast<DWORD>(0x0000f000)) != 0x9000001a) return Availability::blocked;
    if (attributes & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN |
                      FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)) return Availability::needsDownload;
    return Availability::local;
}
inline Availability onHandle(HANDLE h, DWORD attributes) {
    if (!(attributes & FILE_ATTRIBUTE_REPARSE_POINT)) return classify(attributes,0);
    FILE_ATTRIBUTE_TAG_INFO info{};
    if (!GetFileInformationByHandleEx(h,FileAttributeTagInfo,&info,sizeof(info))) return Availability::blocked;
    return classify(info.FileAttributes,info.ReparseTag);
}
inline Availability atPath(const std::filesystem::path& path, DWORD attributes) {
    if (!(attributes & FILE_ATTRIBUTE_REPARSE_POINT) || attributes == INVALID_FILE_ATTRIBUTES)
        return classify(attributes,0);
    HANDLE h=CreateFileW(path.c_str(),FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                         nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT|FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_NO_RECALL,nullptr);
    if (h==INVALID_HANDLE_VALUE) return Availability::blocked;
    auto result=onHandle(h,attributes);
    CloseHandle(h);
    return result;
}
inline bool unusableExisting(const std::filesystem::path& path) {
    DWORD attrs=GetFileAttributesW(path.c_str());
    if(attrs==INVALID_FILE_ATTRIBUTES) {
        DWORD error=GetLastError();return error!=ERROR_FILE_NOT_FOUND && error!=ERROR_PATH_NOT_FOUND;
    }
    return atPath(path,attrs)!=Availability::local;
}
inline std::filesystem::path localFolder(const std::filesystem::path& supplied) {
    if(supplied.empty())throw std::runtime_error("Choose a vault folder first.");
    auto result=std::filesystem::absolute(supplied).lexically_normal();
    result.make_preferred();
    const auto& name=result.native();
    size_t boundary=result.root_path().native().size();
    size_t share=name.starts_with(L"\\\\?\\UNC\\")?8:
        (name.starts_with(L"\\\\")&&!name.starts_with(L"\\\\?\\")?2:std::wstring::npos);
    if(share!=std::wstring::npos) {
        auto server_end=name.find(L'\\',share);
        auto share_end=server_end==name.npos?name.npos:name.find(L'\\',server_end+1);
        boundary=share_end==name.npos?name.size():share_end;
    }
    auto current=result;
    while(current.native().size()>boundary && current.has_relative_path()) {
        // An extended DOS drive root is parsed as a namespace root plus "C:".
        if(current.filename().wstring().ends_with(L':'))break;
        DWORD a=GetFileAttributesW(current.c_str());
        if(a==INVALID_FILE_ATTRIBUTES||!(a&FILE_ATTRIBUTE_DIRECTORY)||atPath(current,a)!=Availability::local)
            throw std::runtime_error("Choose a locally available folder whose path does not cross a link or junction.");
        current=current.parent_path();
    }
    return result;
}
}
