@echo off
setlocal
cd /d "%~dp0"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto :missing
for /f "usebackq tokens=*" %%I in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSINSTALL=%%I"
if not defined VSINSTALL goto :missing
call "%VSINSTALL%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
set "CMAKE=%VSINSTALL%\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
set "NINJA=%VSINSTALL%\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe"
if not exist "%CMAKE%" goto :missing
if not exist "%NINJA%" goto :missing
rem CMake must decode the localized MSVC /showIncludes prefix as Ninja receives it.
for /f "tokens=2 delims=:" %%P in ('chcp') do set /a "PREVIOUS_CODEPAGE=%%P" >nul
if not defined PREVIOUS_CODEPAGE exit /b 1
chcp 65001 >nul || exit /b 1
call :build
set "BUILD_RESULT=%ERRORLEVEL%"
chcp %PREVIOUS_CODEPAGE% >nul
exit /b %BUILD_RESULT%

:build
rem An older cache may hold a misdecoded prefix and objects with no recorded headers.
set "FRESH="
if exist "build\CMakeCache.txt" if not exist "build\CMakeFiles\ia-brain-utf8-deps" set "FRESH=--fresh"
"%CMAKE%" %FRESH% -S . -B build -G Ninja "-DCMAKE_MAKE_PROGRAM=%NINJA%" -DCMAKE_BUILD_TYPE=Release -DCMAKE_TRY_COMPILE_CONFIGURATION=Release
if errorlevel 1 exit /b 1
type nul >"build\CMakeFiles\ia-brain-utf8-deps" || exit /b 1
"%CMAKE%" --build build --parallel 4
if errorlevel 1 exit /b 1
copy /y "build\IA Brain V1.exe" ".\IA Brain V1.exe" >nul || exit /b 1
copy /y "build\IA Brain CLI.exe" ".\IA Brain CLI.exe" >nul || exit /b 1
echo Built IA Brain V1.exe and IA Brain CLI.exe.
exit /b 0
:missing
echo Install Visual Studio C++ desktop tools with CMake and the Windows SDK.
exit /b 1
