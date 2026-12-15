# Fenix_Win11

Fenix_Win11 is a Windows 11 command-line app for reviewing local Git changes, keeping resumable sessions, and searching Markdown notes. It runs in PowerShell or Command Prompt.

## Quick start

Install Node.js 26 or newer and Git for Windows. Open a terminal in this folder and run:

```powershell
.\fenix-win11.cmd doctor
.\fenix-win11.cmd walkthrough
.\fenix-win11.cmd --help
```

The walkthrough runs offline. It creates a temporary repository, approves a proposed change, runs a regression test, and undoes the change.

Sessions are stored in SQLite under `%LOCALAPPDATA%\Fenix_Win11`. Set `ISSUEWORK_HOME` to use a different directory. Set `FENIX_VAULT` to search a local Markdown vault.

## Integrations

Ollama and llama.cpp require a separate local server. The llama.cpp provider defaults to `http://127.0.0.1:8080/v1`. Set `NMN_LLAMA_KEY_FILE` if that server requires a key.

DeepSeek and Grok API requests require explicit opt-in and credentials supplied by the operator. Vendor account sign-in through the bundled Linux launchers is unavailable in this edition. The AI Brain desktop app is a separate installation. Set `IA_BRAIN_BIN` to its executable to try citation launch. PDF text attachments require `pdftotext.exe` on PATH.

Run `npm.cmd test` for the Windows test suite.
