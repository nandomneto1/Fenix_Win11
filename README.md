# Fenix_Win11

FenixCLI is a Windows 11 desktop workspace for conversations, source code, Git reviews and Markdown notes. **IA Brain, Knowledge Atlas, Issuework and the integrated terminal are included in the download.** You can try the workspace without signing in.

![FenixCLI in dark mode with the project sidebar, golden phoenix and message composer](docs/images/fenix-cli.png)

[Install](#install-and-start) · [Apps](#apps-and-shortcuts) · [Chat](#chat) · [Code](#code) · [Terminal](#integrated-terminal-and-commands) · [Tasks](#tasks-and-git-reviews) · [IA Brain](#ia-brain-and-atlas) · [Command reference](#command-reference) · [Troubleshooting](#troubleshooting)

## Install and start

1. On GitHub choose **Code → Download ZIP**. Extract the entire archive into a writable local folder. Keep the two launchers beside the `bin`, `src` and `desktop` directories.
2. Use Windows 11 x64 with [Node.js 26 or newer](https://nodejs.org/), [Git for Windows](https://git-scm.com/download/win) and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/).
3. Double-click **fenix-win11.cmd**. The launcher starts a local Node process that connects the desktop to your files and tools. Keep it running while the window is open.
4. Type a short message and press **Enter**. Offline demo saves a conversation locally and returns a fixed response. To generate an AI reply, choose a local model or connect an account.

The prebuilt desktop does not need an npm install. To check the environment, open PowerShell in the extracted folder and run the first command below. Run the other commands individually to try different entry points.

```powershell
.\fenix-win11.cmd doctor
.\fenix-win11.cmd desktop
.\fenix-win11.cmd app
.\fenix-win11.cmd fenix
.\fenix-win11.cmd walkthrough
.\ia-brain.cmd
```

| Entry point | What opens |
| --- | --- |
| No arguments or `desktop` | Desktop workspace with Apps, the editor and terminal dock |
| `app` | Interactive text chat with slash commands |
| `fenix` | Terminal menu for notes, Atlas, tasks and chat |
| `walkthrough` | Offline example that proposes a change in a temporary Git repository, applies it, tests it and undoes it |
| `ia-brain.cmd` | Standalone note editor with its own vault picker |

## Apps and shortcuts

Open **Apps** above the chat list. Select the same entry again to return to a workspace. The first nine shortcuts follow the Linux r46 order.

| Shortcut | App | First action |
| --- | --- | --- |
| Ctrl+1 | Chat | Write a message or reopen a conversation. |
| Ctrl+2 | Skills | Inspect installed instruction packages. |
| Ctrl+3 | IA Brain | Open or create a Markdown note. |
| Ctrl+4 | Atlas | Explore the connections between notes. |
| Ctrl+5 | Tasks | Select a Git folder and describe a change. |
| Ctrl+6 | Plugins | Register or inspect an MCP server. |
| Ctrl+7 | Files | Find an attachment and return to its chat. |
| Ctrl+8 | Schedule | Create a reminder or a repository review. |
| Ctrl+9 | Code | Create a project or edit files from a reply. |
| Ctrl+J | Commands | Toggle the lower panel. It remembers the last session while the app is open. |
| Apps → Terminal | Issuework | Use the interactive terminal chat inside the window. |
| Apps → PowerShell | PowerShell | Start an interactive Windows shell. |
| Apps → Grok Bot | Grok Bot | Send a task to a named routine and collect its reply. |
| Apps → Assistants | Assistants | Start a separate conversation linked to the active chat. |

**Ctrl+B** toggles the sidebar. **Ctrl+I** opens conversation details. **Ctrl+N** starts a chat. Use the appearance button to switch between dark and light themes. In a guided tool panel, choosing an action fills in the command. Fill in the requested fields, check the resulting command and choose **Run**. Some read-only lists load immediately.

## Chat

### Organize conversations

- **New chat** opens an empty composer. Press **Enter** to send or **Shift+Enter** for a line break. Unsent desktop drafts are stored locally by chat or project.
- **Projects → +** creates or selects a group. The chat menu lets you pin a conversation or move it to a group. The project menu pins a group or removes its grouping while retaining the chats. Grouping chats does not grant filesystem access.
- **Search** filters chat titles and group names. Expand a group, choose **Show more**, then select a chat. **Load earlier messages** retrieves another page of up to 100 turns.
- **Branch from this turn** copies the conversation through a completed reply. Continue the branch without changing the original thread. Creating the branch sends nothing to a provider.
- **Copy** copies one message. **Activity and usage** shows the recorded attempts, provider, tool events and usage values available for a turn. **Retry** resubmits a pending message. Check the original account before retrying an uncertain delivery.

### Choose a model

Click the model name in the composer. For Ollama or llama.cpp, start the server separately and enter the model identifier it serves. For an account, choose the provider, check its status, select **Connect** and finish the official client's sign-in flow in the integrated terminal. Return to the model picker to choose a model and reasoning level. Use **Use provider** to apply the choice.

| Provider | Required setup |
| --- | --- |
| Offline demo | No server, credentials or tools. Attachments require an AI provider. |
| Ollama | Running local Ollama server and an installed model. Use `ollama list` to check names. |
| llama.cpp | Running OpenAI-compatible server. The default is `http://127.0.0.1:8080/v1`. Set `NMN_LLAMA_URL` or `NMN_LLAMA_KEY_FILE` when needed. |
| Codex | Native `codex.exe` on PATH and an authorized account. |
| Claude 1 and Claude 2 | Native `claude.exe` on PATH. The two entries use distinct configuration folders. |
| Gemini | Native `agy.exe` on PATH. The client cannot request individual approvals here. |
| Grok | Native `grok.exe` on PATH. Account chat, the Grok API and Grok Bot are separate connections. |

The provider catalog lists choices supported by the adapter. Account access, quotas and model availability depend on the installed client and provider. Never paste passwords or access tokens into a chat.

### GPT-6.3 Astra and persistent mode

Select **OpenAI · ChatGPT** in the model picker, choose **gpt-6.3-astra**, set **Reasoning effort** to **Persistent (up to 24 hours)** and click **Use provider**. Review the request before sending. The composer shows **Persistent** while selected. To switch it off, select **default** or a shorter reasoning level.

In the interactive terminal, use one of these commands:

```text
/model codex gpt-6.3-astra persistent
/model codex gpt-6.3-astra default
/model codex gpt-5.6-luna medium
```

Persistent is opt-in for Astra 6.3 only. The chat remembers this choice for future messages. Each task can finish early and may use more of your account quota. Keep FenixCLI running and the computer awake. Closing the app interrupts work. Reopening the chat restores the conversation, not an active Codex job. Workspace permissions and approval prompts still apply.

Use an up-to-date Codex CLI with a ChatGPT account that supports the selected mode. Fenix passes the level to Codex and gives it five minutes to deliver the final reply after the 24-hour window. Regular requests retain the existing four-minute CLI and fifteen-minute streaming limits. See [OpenAI's persistent reasoning guide](https://developers.openai.com/api/docs/guides/persistent-reasoning) for how the mode works.

### Files, context and permissions

Choose **Chat only** beneath the composer to configure the next request.

1. Choose **Select files** or enter up to eight absolute paths, one per line. The combined limit is 12 MiB, with up to 5 MiB per photo. PDF text extraction requires `pdftotext.exe` on PATH. Support for images depends on the selected model.
2. Select **Keep a local copy** to make the original available for later restoration. Otherwise the history contains attachment metadata. Text already inserted into a message remains part of that message.
3. Select a workspace only when a model needs project access. Choose an access mode from the table below.
4. Choose whether to omit earlier turns or include selected turn IDs. Exclusions persist once the request is saved. Branch first to preserve a separate continuation with the previous context.
5. Apply the settings and send. Account requests and requests with attachments or workspace access require review. **Always preview outgoing context** also previews ordinary requests. Closing a preview keeps the draft without sending it.

| Mode | Effect |
| --- | --- |
| Chat only | No project tools. Only the prepared conversation and selected attachments are included. |
| Custom permissions | Commands, edits and network requests are blocked unless selected for approval. Leave all three unchecked for read-only access on supported clients. A shell command can edit files and use the network, so enabling command requests requires all three categories. |
| Ask before actions | The client can request approval for supported actions. Unanswered desktop prompts expire after two minutes. |
| Allow edits | The provider can edit the selected workspace within its supported policy. |
| Full access | The provider can execute commands and change files with your account privileges without individual prompts. Use only in a trusted environment. |

The **+** button inserts a small text file directly into the message, subject to the 20,000-character composer limit. **Apps → Files** lists recent attachment records. Click a title to reopen its chat. **Restore local copy** verifies the saved bytes against their SHA-256 digest, previews supported text or images and offers a download. A file that was never retained cannot be reconstructed from its digest.

### Details and assistants

**Ctrl+I** shows the project, model, related branches, code revisions, conversation files and assistants. Enter a Git folder and select **Refresh changes** to see its branch, changed paths and line counts. Open a file to compare staged changes and working-tree changes separately. Untracked files have no tracked patch. **Open commands** uses the folder without granting it to an AI model.

**Apps → Assistants** starts a child chat with the selected model. Open a saved conversation, enter a self-contained task and select **Start assistant**. The child receives its own task without parent history, attachments or workspace tools. Account requests still require review. Reopen the result from Assistants or the sidebar.

## Code

### Create and edit a project

1. Choose **Apps → Code → New project**. Enter a title and select Python or a board. **Start a PlatformIO project** goes straight to the board list.
2. Use the two selectors to switch projects and source files. **Add file** takes a relative path such as `lib/helper.py` and creates a new revision. **Reload** reads the on-disk file.
3. Edit the source and press **Ctrl+S** or **Save**. If the file changed on disk, save is refused. Copy any edits you need before reloading. Save before closing the application.
4. **Terminal** opens PowerShell in the project directory. **Open in VS Code** launches the project folder and entry file if VS Code is installed in its standard Windows location.

### Turn a reply into source files

Ask for one complete fenced block per file. A reply can contain several blocks.

````text
```python filename=main.py
from greeting import hello
print(hello())
```

```python filename=greeting.py
def hello():
    return "Hello, Fenix!"
```
````

Recognized code in completed AI replies is saved locally. Follow-up requests such as “Update this example” can create a revision based on the previous project in the same conversation. “New project” starts fresh. Set `FENIX_CODE_AUTO=0` before launch to disable the built-in automatic importer.

Use **Open in Code** on a reply or **Code → From chat** to import manually. Choose a new project or a revision of an existing one. You can also edit and download an individual snippet. The importer accepts up to 128 source files and 8 MiB per project. It rejects unsafe paths and keeps generated PlatformIO configuration in a review file. Importing source never runs it.

### Build and compile tests

The templates cover ESP32 Dev Module, ESP32-S3-DevKitC-1, ESP32-C3-DevKitM-1, Raspberry Pi Pico, Pico W, Pico 2, Pico 2 W and Arduino Uno R3. Select the exact board. A chip family alone can be ambiguous.

Install PlatformIO Core with `pio.exe` on PATH or in `%USERPROFILE%\.platformio\penv\Scripts`. **Change board** creates a new revision. Check the source, active `platformio.ini` and any `platformio.ini.review` files before continuing.

| Action | What runs |
| --- | --- |
| Build | `pio run` compiles and links the firmware. |
| Compile tests | `pio test --without-uploading --without-testing` compiles the test program. It does not execute tests on a board. |
| VS Code tasks | Fenix generates process tasks for supported Python, JavaScript, C/C++, HTML, Bash, Rust, Go and PlatformIO projects. Install the corresponding toolchain before using a task. |

A build may download dependencies or run project scripts. Neither built-in PlatformIO action requests a device upload. The build log appears below the editor.

## Integrated terminal and Commands

Use the terminal button or **Ctrl+J**. The panel runs inside the desktop. Use the session menu to switch between **Commands**, **PowerShell**, **Command Prompt** and **Issuework**.

- **Commands** runs a single PowerShell command in the selected directory. Enter `Get-Location` and select **Run** to check the folder. **Stop** cancels the running process tree. Expand a result to copy its command or output.
- **Keep this command out of saved history** is checked by default. If you clear it in a saved chat, Fenix retains up to 40 entries for that chat and limits captured output. Redaction is best effort. Never enter secrets in this panel.
- **PowerShell** and **Command Prompt** keep an interactive session alive while you switch views. Edit the folder field and select **Restart** to start a new shell there. **Stop** ends the session and its processes. The shell can maintain its own history.
- **Issuework** opens the same conversation interface as `fenix-win11.cmd app`. **Issuework tools** provides guided diagnostics, provider listings, projects and vault search.
- **Resize** enlarges the dock. **Collapse** hides it while sessions continue. The desktop does not automatically send terminal output to chat. Review any output you choose to paste.

## Tasks and Git reviews

A chat is a conversation. A task is an Issuework session tied to a Git repository, an issue description and a specific set of files. A proposal has a receipt that identifies the changes you reviewed.

### Review a change end to end

1. Open **Apps → Tasks → Create**. Enter the Git root, one repository-relative file and the task description. Use the command line below the form to add more `--file` arguments. Choose **Run**.
2. Copy the session ID. **Plan** requests a proposal. **Resume** displays the session and lets you inspect the plan, diff and receipt. **Evidence** searches for relevant context. **Trace** and **History** explain recorded actions.
3. Choose **Approve** with the session ID and current receipt to apply the proposed files, or **Deny** to reject the proposal. **Redirect** creates a follow-up session with a revised instruction.
4. **Test** runs the selected test with explicit permission. **Check** evaluates a candidate against a test. Review the generated command before running either action because repository tests execute code.
5. **Undo** requires the receipt and checks the current files before reverting the applied change. If a write was interrupted, choose **Recover** before retrying. Keep independent Git backups of important work.

For a first run, try `.\fenix-win11.cmd walkthrough`. For your own repository, replace the example folder and filenames below. Substitute the IDs returned by the previous commands for `SESSION_ID` and `RECEIPT`.

```powershell
.\fenix-win11.cmd new C:\Projects\Example --issue "Clarify the setup instructions" --file README.md --defer-plan
.\fenix-win11.cmd list
.\fenix-win11.cmd plan SESSION_ID
.\fenix-win11.cmd resume SESSION_ID
```

Only after reviewing the diff, run `.\fenix-win11.cmd approve SESSION_ID RECEIPT`. To undo an approved patch, use `.\fenix-win11.cmd undo SESSION_ID RECEIPT`.

### Providers, permissions and independent reviews

For a model-generated proposal, supply `--provider` and `--model` when creating a session. The fixture provider is for deterministic examples. Ollama and llama.cpp use local servers. DeepSeek and Grok API proposals require your own credentials and permission to send selected context. Account sign-in for chat does not configure these API credentials.

**Tasks → Permissions** displays policy. **Policy** sets `allow`, `ask`, `deny` or `revoke` for a repository. **Permission log** shows past decisions. The actions are `vault.read`, `citation.write`, `desktop.open`, `provider.remote`, `context.vault-to-remote`, `test.run` and `apply`. Sharing vault excerpts with a remote provider is denied by default. A policy setting does not replace a required receipt or explicit test flag.

To request a second opinion, run `review preview SESSION_ID --model ollama:MODEL`. Inspect the exact issue, plan and diff. Repeat the model arguments with `review run SESSION_ID --model ollama:MODEL --confirm DIGEST`. Use `review list SESSION_ID` to read previous reviews. Up to two distinct local models can review a proposal. Reviews do not apply changes.

## Skills and Plugins

### Skills

A skill packages instructions in `SKILL.md` and may include local resources. Choose **Apps → Skills**.

| Action | How it works |
| --- | --- |
| Installed, Show, Library | List the local library, read a named skill or locate its directory. |
| Install | Copy a single skill folder. Review its instructions before enabling it. |
| Import Markdown | Give a Markdown file a skill name and import it as a package. |
| Catalog, Import | Inspect a folder of packages, then import the catalog. |
| Enable, Disable | Include or exclude the instructions in local model chats. New skills start disabled. |
| Move to Trash | Archive the selected installed skill in the profile's local trash. |

### Plugins and MCP

**Apps → Plugins → Add** registers a name and a public HTTPS MCP endpoint. A new plugin starts disabled. **Show** displays the configuration. **Enable** permits requests to that server. **Tools** and **Resources** request its advertised catalogs. **Read resource** retrieves a URI from the advertised list. **Disable** prevents further use and **Delete** removes the local registration. Listing a tool does not execute it.

```powershell
.\fenix-win11.cmd plugins list
.\fenix-win11.cmd plugins show SERVER_NAME
.\fenix-win11.cmd mcp tools SERVER_NAME
.\fenix-win11.cmd mcp resources SERVER_NAME
```

## Schedule

**Apps → Schedule** separates chat reminders from background repository checks.

- **Reminders** stores a title and local date and time. An alert appears while FenixCLI is open or when it next opens. **Draft in chat** places the text in the composer for review. It never sends a message automatically. Edit, mark done, restore or remove reminders. **Undo removal** recovers the last deletion while the panel remains open.
- **One time** uses a timestamp with a UTC offset. **Repeat** uses a duration such as `2h`. **Daily** uses a local time and an IANA zone such as `Etc/UTC`. Each review needs an existing task session.
- **Start worker** starts background processing. **Worker status** shows its state. **Run due** processes due jobs now. **Stop worker** stops background processing without cancelling scheduled jobs.
- **History** shows results. **Incidents** lists problems. **Reactivate** resumes a paused job. **Cancel** removes a job from future processing. A scheduled test requires both a selected test and explicit permission.

```powershell
.\fenix-win11.cmd automation add SESSION_ID --daily 09:00 --tz Etc/UTC
.\fenix-win11.cmd automation list
.\fenix-win11.cmd automation start
.\fenix-win11.cmd automation status
.\fenix-win11.cmd automation history
```

## IA Brain and Atlas

![Knowledge Atlas showing the synthetic garden vault](docs/images/ia-brain-atlas.png)

**IA Brain** opens the Markdown workspace in a native Windows window. On first launch it copies the synthetic example into a writable notebook. Use the vault picker to open another folder. FenixCLI can also target a specific vault with `FENIX_VAULT`.

| Feature | How to use it |
| --- | --- |
| File explorer and notes | Select a folder, create a note with Ctrl+N, edit it and save with Ctrl+S. Use the daily note action for dated entries. |
| Read, Edit and live preview | Choose a reading view, the Markdown editor or a split preview. The formatting controls insert headings, emphasis, links, code and tasks. Use `[[Note title]]` to create a note link. |
| Search and details | Find a note, open it and inspect its information and links. Alt+Left and Alt+Right navigate previously opened notes. |
| Knowledge graph and Atlas | Open Atlas directly from Apps or use the graph in the editor. Select nodes to explore relationships. Fit recenters the graph. The graph view also offers queries and JSON export. |
| Canvas and Collections | Arrange material spatially on a canvas or inspect a tabular collection of notes. |
| Vault retrieval and tools | Search indexed content, inspect the vault and use available indexing tools. Python Graphify workers and local embedding models require a separately provisioned compatible engine. |
| Native command line | Run `IA Brain CLI.exe` with a vault folder, a command and an optional JSON payload. The `profile` command reports information about the selected vault. |

### Link a note to a task

Choose an existing Markdown folder. Set the environment variable before launching FenixCLI from the same PowerShell window. The commands below use the included synthetic notes.

```powershell
$env:FENIX_VAULT = (Resolve-Path '.\desktop\ia-brain\example-vault').Path
.\fenix-win11.cmd vault search "garden"
.\fenix-win11.cmd cite SESSION_ID --query "garden"
.\fenix-win11.cmd citations SESSION_ID --verify
.\fenix-win11.cmd open SESSION_ID --dry-run
.\fenix-win11.cmd open SESSION_ID
```

Search reads the vault. If no index is available, the CLI can scan notes in memory. **Cite** records the source path and line range in the task database. Use `--path NOTE.md --line 10 --line-end 14` instead of `--query` for an exact range. **Verify citations** checks the saved references. **Open in IA Brain** opens the cited file. The task timeline and approvals remain in Issuework. Clear the override with `Remove-Item Env:FENIX_VAULT` to return to the selected notebook.

## Grok Bot

A bot is a named external routine. Configure it outside the repository before starting FenixCLI. For a bot called `EXAMPLE`, set `FENIX_BOT_EXAMPLE_URL` to its official HTTPS routine URL and `FENIX_BOT_EXAMPLE_TOKEN` to its credential. Spaces and hyphens in a name become underscores in the environment variable prefix.

1. Choose **Apps → Grok Bot**, enter the bot name and task, and confirm the outgoing request.
2. Keep the receipt. **Accepted** means the routine accepted the request. **Unconfirmed** means delivery could not be established. Check before resending.
3. To record an answer manually, paste a complete JSON reply with the matching `bot`, `request_id` and nonempty `answer`. Select **Collect reply**.
4. For a compatible private relay, configure `FENIX_BOT_EXAMPLE_MAILBOX` and `FENIX_BOT_EXAMPLE_READER` before sending. Leave the reply field empty and choose **Collect reply** to check the original mailbox. The relay server is separate.

## Command reference

Run commands in PowerShell from the extracted folder. Prefix each command in the tables with `.\fenix-win11.cmd`. For example, `chat list` becomes `.\fenix-win11.cmd chat list`. In the interactive terminal, use slash commands directly.

### Interactive chat

| Input | Result |
| --- | --- |
| `/new [title]`, `/chats [term]`, `/resume [ID]` | Create, find or reopen a chat. Omitting the ID resumes the latest chat. |
| `/history`, `/branch TURN_ID [title]` | Inspect earlier turns and attempts or continue from a completed answer. |
| `/models`, `/model`, `/model PROVIDER MODEL [LEVEL]` | List choices, display the current model or change it. Use `/model demo` for offline mode. |
| `/connect PROVIDER`, `/status PROVIDER` | Start official sign-in or check the account. |
| `/skills [command]` | List skills or run a skill management action. |
| `/atlas`, `/search TERM` | Open the note graph or find and select a note. |
| `/tasks`, `/new-task` | Resume a Git review or create a session. |
| `/review`, `/draft`, `/retry` | Toggle previews, review an unsent message or retry the last pending request. |
| `/issuework COMMAND` | Run an Issuework subcommand without leaving the conversation. |
| `/help`, `/exit` | Display shortcuts or close the interactive app. |

### Scripted chat

Use `chat providers`, `chat status PROVIDER` and `chat connect PROVIDER` to inspect account access. `chat new` creates a conversation. `chat list` returns IDs. `chat show ID --limit 50` reads recent turns. Add `--before TURN_ID` for an earlier page. `chat resume ID` reopens an interactive conversation. `chat configure` changes the provider, model or effort. `chat branch ID --at TURN_ID` creates an independent continuation.

```powershell
.\fenix-win11.cmd chat new "Example" --provider demo --no-open
.\fenix-win11.cmd chat list
"Explain the example" | .\fenix-win11.cmd chat preview CHAT_ID --stdin
```

For a reviewed request, pipe the same text to `chat send CHAT_ID --stdin --confirm TOKEN` with the same options. Repeat `--attach PATH` for each file. Use `--keep-attachments` to retain copies. `chat preview CHAT_ID --retry` prepares a retry. Re-select the original files in order or explicitly preview `--without-attachments`. Use `chat retry CHAT_ID --confirm TOKEN` to dispatch. See `chat --help` for event streaming, context selection and revision checks.

### Repository utilities

| Command | Purpose |
| --- | --- |
| `--help`, `--version`, `doctor`, `projects` | Show supported commands, version, diagnostics and known repositories. |
| `walkthrough`, `tour`, `revision-demo`, `demo NEW_DIRECTORY` | Try the offline workflow, a broader guided example, a revision exercise or a generated sample repository. |
| `inspect REPO --issue "description"`, `evidence REPO --query "term"` | Inspect relevant source or locate evidence before creating a task. |
| `semver-diff FROM TO` | Compare semantic versions with the bundled version library. |
| `list --query TEXT`, `resume --last --repo REPO` | Filter sessions or reopen the latest one for a repository. |
| `redirect SESSION_ID --issue-stdin` | Pipe a revised issue description to a new session. |
| `trace SESSION_ID`, `history SESSION_ID` | Inspect recorded execution details and the task timeline. |
| `revise SESSION_ID TEST_FILE --allow-test` | Request another proposal using test feedback. Use `--max-rounds` and `--max-model-calls` to bound retries. Review `--share-failure` before sharing test output. |
| `lessons list REPO`, `lessons show REPO ID` | Inspect recorded lessons. Use `edit`, `accept`, `retire` or `forget` to manage their lifecycle. |
| `lessons reflect`, `revise-failed`, `trial-revision`, `accept-revision` | Use a local model to propose improvements, compare a revision to a previous procedure or a baseline, then explicitly accept it. See `lessons --help` for evidence and test requirements. |
| `lessons install-skill REPO ID --name NAME` | Package a lesson as a reusable local skill. |
| `sources fetch URL`, `sources search TEXT URL` | Read a public HTTPS text source or search up to three supplied URLs. Results include provenance and excerpts. |
| `github show OWNER/REPOSITORY NUMBER` | Read a public issue or pull request. `--issue-text` produces a bounded description suitable for a new task. |

## Storage and privacy

| Location | Contents |
| --- | --- |
| `%LOCALAPPDATA%\Fenix_Win11` | Default profile. Set `ISSUEWORK_HOME` before launch for a separate profile. |
| `chats.sqlite`, `sessions.sqlite` | Conversations, optional attachment bytes, task history, citations and approvals. |
| `commands.sqlite`, `bot.sqlite` | Saved local commands and bot receipts. |
| `desktop`, `accounts`, `code\projects` inside the profile | WebView settings, drafts, project groups, reminders, provider state and local source revisions. |
| `desktop\ia-brain\notebooks` and `desktop\ia-brain\userdata` in the extracted folder | Portable IA Brain notebooks and preferences. An external vault remains where you selected it. |

Keep backups of the profile and notebooks before replacing the extracted folder. Do not publish a used installation folder, account profiles, environment files, chat databases or private vaults. Local storage can contain sensitive text. Remote requests, plugins, account sign-in, dependency downloads and public source lookups use the network.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No desktop window | Run `.\fenix-win11.cmd doctor` in PowerShell. Verify Node 26+, WebView2 and the complete extracted directory. |
| Empty or missing shell | Confirm that `desktop\fenix\FenixConsole.exe` is present. Select a valid folder and restart the session. |
| A model cannot connect | Check its native executable on PATH, use **Check status**, then verify the account or local server. |
| The vault is different from the one you expect | Check `FENIX_VAULT` and the IA Brain vault picker. Reopen existing terminal sessions after a change. |
| A build cannot start | Check the selected board, `platformio.ini`, PlatformIO installation and package access. |
| The editor refuses to save | The source may have changed outside Fenix. Preserve your edits separately, reload and compare. |

## Build and test

The Windows host and ConPTY bridge live in [desktop/fenix](desktop/fenix). The desktop UI is local HTML, CSS and JavaScript. [bin](bin) and [src](src) contain the command dispatcher and application logic. [test](test) contains the automated regression suite. See the [IA Brain build guide](desktop/ia-brain/README.md) and [third-party notices](THIRD-PARTY.md).

Install Visual Studio with Desktop development with C++, the Windows SDK, CMake and Ninja. Close the running desktop and its terminal sessions before rebuilding.

```powershell
.\desktop\fenix\build.cmd
.\desktop\ia-brain\build.cmd
npm.cmd test
```

### Windows scope

The menu and workflows follow Linux r46. Windows uses WebView2, native PowerShell and Command Prompt through ConPTY, Windows account permissions and a separate IA Brain window. Linux desktop services, USB profile isolation and Linux-specific launchers are not included. Live provider sign-in, external relay delivery and hardware behavior depend on your setup. A successful test build is not a hardware test.
