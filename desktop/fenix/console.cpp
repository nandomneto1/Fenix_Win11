// ConPTY bridge. The parent sends a length-prefixed stream of input and size changes.
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <thread>
#include <vector>
#include <string>
#include <cstdint>

bool writeAll(HANDLE file, const char* data, DWORD count) {
    DWORD n;
    while (count) {
        if (!WriteFile(file,data,count,&n,nullptr) || !n) return false;
        data += n;
        count -= n;
    }
    return true;
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 5) return 1;
    HANDLE in, writer, reader, out;
    if (!CreatePipe(&in,&writer,nullptr,0) || !CreatePipe(&reader,&out,nullptr,0)) return 2;
    HPCON console;
    COORD size{static_cast<SHORT>(_wtoi(argv[1])),static_cast<SHORT>(_wtoi(argv[2]))};
    if (FAILED(CreatePseudoConsole(size,in,out,0,&console))) return 3;
    CloseHandle(in);
    CloseHandle(out);
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr,1,0,&bytes);
    std::vector<char> memory(bytes);
    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof(si);
    si.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(memory.data());
    if (!InitializeProcThreadAttributeList(si.lpAttributeList,1,0,&bytes) ||
        !UpdateProcThreadAttribute(si.lpAttributeList,0,PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            console,sizeof(console),nullptr,nullptr)) return 4;
    HANDLE job = CreateJobObjectW(nullptr,nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job || !SetInformationJobObject(job,JobObjectExtendedLimitInformation,&limits,sizeof(limits))) return 5;
    PROCESS_INFORMATION process{};
    HANDLE inputPipe = GetStdHandle(STD_INPUT_HANDLE);
    HANDLE outputPipe = GetStdHandle(STD_OUTPUT_HANDLE);
    SetStdHandle(STD_INPUT_HANDLE,nullptr);
    SetStdHandle(STD_OUTPUT_HANDLE,nullptr);
    SetStdHandle(STD_ERROR_HANDLE,nullptr);
    if (!CreateProcessW(argv[3],argv[4],nullptr,nullptr,FALSE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,nullptr,nullptr,&si.StartupInfo,&process)) return 6;
    SetStdHandle(STD_INPUT_HANDLE,inputPipe);
    SetStdHandle(STD_OUTPUT_HANDLE,outputPipe);
    DeleteProcThreadAttributeList(si.lpAttributeList);
    if (!AssignProcessToJobObject(job,process.hProcess)) {
        TerminateProcess(process.hProcess,1);
        return 7;
    }
    std::thread output([reader]{
        char data[16384];
        DWORD n;
        while (ReadFile(reader,data,sizeof(data),&n,nullptr) && n)
            if (!writeAll(GetStdHandle(STD_OUTPUT_HANDLE),data,n)) ExitProcess(8);
    });
    ResumeThread(process.hThread);
    CloseHandle(process.hThread);
    std::thread([writer,console,job]{
        std::string pending;
        char data[16384];
        DWORD n;
        while (ReadFile(GetStdHandle(STD_INPUT_HANDLE),data,sizeof(data),&n,nullptr) && n) {
          pending.append(data,n);
          while (pending.size() >= 4) {
            uint32_t length;
            memcpy(&length,pending.data(),4);
            if (!length || length > 1048576) ExitProcess(9);
            if (pending.size() < length+4) break;
            auto packet = pending.substr(4,length);
            pending.erase(0,length+4);
            if (packet[0]=='s' && length==5) {
                COORD next{};
                memcpy(&next,packet.data()+1,4);
                ResizePseudoConsole(console,next);
            } else if (packet[0]=='i' && !writeAll(writer,packet.data()+1,length-1)) break;
        }
        }
        TerminateJobObject(job,1);
    }).detach();
    WaitForSingleObject(process.hProcess,INFINITE);
    CloseHandle(process.hProcess);
    CloseHandle(job);
    ClosePseudoConsole(console);
    output.join();
    return 0;
}
