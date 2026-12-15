# IA Brain for Windows 11

Run `ia-brain.cmd` from the repository root to open the desktop app. The editor and the Knowledge Atlas use the Markdown vault you select. The bundled example vault is synthetic. The CLI companion supports `--help`.

## Build from source

Install the Visual Studio **Desktop development with C++** workload, including the Windows SDK and CMake tools. From this folder, run `.\build.cmd`. The build produces `IA Brain V1.exe` and `IA Brain CLI.exe`. Keep the `ui` and `example-vault` folders beside the desktop executable. The app uses the installed Microsoft Edge WebView2 Runtime.

Run `ctest --test-dir build --output-on-failure` from a Visual Studio Developer PowerShell to execute the native tests.

Third-party notices are preserved under `third_party/` and `ui/vendor/`. Python-based Graphify and embedding features require a compatible engine supplied separately.
