# Fenix_Win11

FenixCLI brings chat, Git review sessions and Markdown notes into one Windows 11 workspace. **IA Brain and its Knowledge Atlas ship in the same download.** The desktop layout follows the Linux r46 workspace. The Windows host uses WebView2 and runs Issuework locally through Node.js.

![FenixCLI desktop with the golden phoenix, project sidebar and message composer](docs/images/fenix-cli.png)

## Start on Windows 11 x64

1. Download the ZIP from **Code → Download ZIP** and extract the entire folder.
2. Install Node.js 26 or newer, Git for Windows and the Microsoft Edge WebView2 Runtime.
3. Double-click **fenix-win11.cmd**. Keep the launcher running while you use the desktop.
4. Type a message in **Offline demo** and press Enter. This mode exercises local chat storage without contacting a model. Choose a provider in the composer for AI responses.

You can also run these commands from PowerShell in the extracted folder.

```powershell
.\fenix-win11.cmd desktop
.\fenix-win11.cmd app
.\fenix-win11.cmd doctor
.\fenix-win11.cmd walkthrough
.\ia-brain.cmd
```

Use `desktop` for the graphical workspace and `app` for a terminal conversation. Run `doctor` to check your setup. The offline walkthrough creates a temporary Git repository, proposes a patch, records approval, runs a regression test and undoes the change.

## Inside Apps

| App | What you can do |
| --- | --- |
| Chat | Pin conversations, organize projects, search titles, load older messages, retry a failed turn or branch from a reply. |
| Skills | Inspect, import, install, enable, disable and remove local skills. |
| IA Brain | Open the Markdown editor. The first launch copies the example notes into a writable library. |
| Atlas | Explore connections between notes in IA Brain. |
| Tasks | Create a review session, resume it, inspect history and approve or undo a patch using its receipt. |
| Plugins | Register HTTPS MCP endpoints and manage their enabled state. |
| Files | Find attachments by conversation and restore a copy if you chose to keep one. |
| Schedule | Set local reminders or schedule one-time, repeated and daily reviews. Start the automation worker for background reviews. Reminders appear when the desktop is open. |
| Code | Edit and download code blocks from replies. Build a trusted PlatformIO project or compile its tests with `pio.exe` on PATH. Builds may run project scripts and download packages. |
| Grok Bot | Submit a task to a configured routine after confirmation. For a bot called EXAMPLE, set `FENIX_BOT_EXAMPLE_URL` and `FENIX_BOT_EXAMPLE_TOKEN` before launch. Paste a JSON reply with matching `bot`, `request_id` and `answer`, or configure `FENIX_BOT_EXAMPLE_MAILBOX` and `FENIX_BOT_EXAMPLE_READER` for a compatible private relay. Choose **Collect reply** to check it. Keep tokens out of the repository. |
| Assistants | Open a saved conversation and start a linked child chat using the selected model. The child receives only its own task. |
| Commands, Terminal and PowerShell | Use guided Issuework commands or open a separate interactive window. |

**Shortcuts** include Ctrl+1 through Ctrl+9 for Chat through Code, Ctrl+J for Commands, Ctrl+B for the sidebar, Ctrl+I for conversation details and Ctrl+N for a new chat. Use Shift+Enter for a line break.

Select **Chat only** to attach a file by path, omit history or grant workspace permissions for the next request. The **+** button inserts a small text file directly into the message. Inserted text becomes part of the chat history. Review the outgoing context before confirming an account request. Full access can allow edits and commands without further prompts.

### Windows integration limits

The Windows port uses separate terminal windows and Windows account permissions. It does not reproduce the Linux desktop sandbox, system controls or USB profile management. Code provides a snippet editor and PlatformIO build controls. The Linux project editor and the Grok relay server are not bundled. Live account access, bot delivery and builds depend on your installed tools and credentials.

## IA Brain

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
- DeepSeek and Grok API requests require explicit opt-in and your own credentials. For account chat, install the corresponding native client on PATH (`codex.exe`, `claude.exe`, `agy.exe` or `grok.exe`). Open Terminal, run `/models`, then use `/connect codex` or another listed provider ID. Model availability depends on your account.
- The IA Brain package includes the editor, Atlas, native CLI and sample vault. Graphify Python workers and local embedding models require a separately provisioned IA Brain engine. CLI PDF text attachments require `pdftotext.exe` on PATH.

## Repository layout

| Path | Contents |
| --- | --- |
| `fenix-win11.cmd` | Desktop and CLI launcher |
| `desktop/fenix/` | Windows host, interface and build script |
| `bin/`, `src/` | CLI entry point and implementation |
| `scripts/`, `test/` | Offline demonstrations and Windows tests |
| `ia-brain.cmd` | Windows launcher for IA Brain |
| [`desktop/ia-brain/`](desktop/ia-brain/) | Desktop executables, source, UI and synthetic vault |

Run `npm.cmd test` for the CLI and desktop bridge tests. To rebuild FenixCLI, install Visual Studio C++ desktop tools with CMake and the Windows SDK, then run `desktop\fenix\build.cmd` after closing the app. See [the IA Brain build guide](desktop/ia-brain/README.md) to rebuild the desktop app.
