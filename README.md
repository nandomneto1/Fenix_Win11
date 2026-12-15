# Fenix_Win11

Fenix_Win11 combines a Git review CLI with IA Brain, a native Windows app for Markdown notes and visual exploration in the Knowledge Atlas. Download or clone this repository to get both applications.

## Get started

1. Choose **Code → Download ZIP** on GitHub and extract the archive to a writable folder.
2. Install Node.js 26 or newer and Git for Windows to use the CLI. IA Brain requires Windows 11 x64 and the Microsoft Edge WebView2 Runtime.
3. Open PowerShell in the extracted folder and run:

```powershell
.\fenix-win11.cmd doctor
.\fenix-win11.cmd walkthrough
.\ia-brain.cmd
```

The walkthrough runs offline in a temporary Git repository. It demonstrates how the CLI shows a proposed patch, records an approval, runs a regression test, and undoes its change. IA Brain opens a synthetic example vault on first launch. Use the app's vault picker to open your own Markdown folder.

## Interface previews

**FenixCLI** showing its offline help output. To try the interactive workspace with the sample vault:

```powershell
$env:FENIX_VAULT = (Resolve-Path .\desktop\ia-brain\example-vault).Path
.\fenix-win11.cmd app
```

![FenixCLI offline help rendered as a terminal preview](docs/images/fenix-cli.png)

**IA Brain** showing the Knowledge Atlas for the synthetic example vault.

![IA Brain Knowledge Atlas with the example garden graph](docs/images/ia-brain-atlas.png)

## Review a change

Start a session by choosing a local Git repository and explicitly listing the files the CLI may use. A proposed change stays in the session until you approve its receipt. You can close the CLI and resume the session later.

```powershell
.\fenix-win11.cmd new C:\Projects\Example --issue "Describe the change" --file README.md --defer-plan
.\fenix-win11.cmd list
.\fenix-win11.cmd resume SESSION_ID
.\fenix-win11.cmd --help
```

Replace `SESSION_ID` with the ID from the listing. Use `--help` for the planning, approval, test and undo commands. The walkthrough uses a deterministic demo provider. For real model proposals, select a configured provider with `--provider` and `--model`.

## Connect notes to a session

1. Set `FENIX_VAULT` to an existing Markdown folder. You can open the same folder from IA Brain.
2. Search from the CLI and save a citation to a task session.
3. Open the cited note in IA Brain. Session history, approvals and tests are managed in the CLI.

```powershell
$env:FENIX_VAULT = 'C:\Notes\Example'
.\fenix-win11.cmd vault search "search words"
.\fenix-win11.cmd cite SESSION_ID --query "search words"
.\fenix-win11.cmd open SESSION_ID
```

The CLI records the source path and line range. IA Brain opens the cited Markdown file. The editor and Atlas work on the vault you select. A citation launch does not restore the CLI task panel inside the editor.

## Local data and optional services

- CLI sessions are stored in `%LOCALAPPDATA%\Fenix_Win11`. Set `ISSUEWORK_HOME` to use another folder.
- Ollama and llama.cpp require a separate local server. The llama.cpp provider defaults to `http://127.0.0.1:8080/v1`. Set `NMN_LLAMA_KEY_FILE` if the server requires a key.
- DeepSeek and Grok API requests require explicit opt-in and your own credentials. Account sign-in through the Linux launchers is unavailable in this Windows package.
- The IA Brain package includes the editor, Atlas, native CLI and sample vault. Graphify Python workers and local embedding models require a separately provisioned IA Brain engine. CLI PDF text attachments require `pdftotext.exe` on PATH.

## Repository layout

| Path | Contents |
| --- | --- |
| `fenix-win11.cmd` | Windows launcher for the review CLI |
| `bin/`, `src/` | CLI entry point and implementation |
| `scripts/`, `test/` | Offline demonstrations and Windows tests |
| `ia-brain.cmd` | Windows launcher for IA Brain |
| [`desktop/ia-brain/`](desktop/ia-brain/) | Desktop executables, source, UI and synthetic vault |

Run `npm.cmd test` for the CLI tests. See [the IA Brain build guide](desktop/ia-brain/README.md) to rebuild the desktop app.
