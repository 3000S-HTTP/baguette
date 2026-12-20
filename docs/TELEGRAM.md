# Telegram guide

Everything in BAGUETTE is operated from a private Telegram chat with your bot. The UI is bilingual (**English / فارسی**) and built with inline keyboards, wizards and confirmation dialogs.

> **Privacy:** only the numeric user ids listed in `TELEGRAM_OWNER_ID` (comma- or space-separated) can use the bot. Messages, callbacks, and commands from any other account — and all group/supergroup/channel traffic — are ignored before any database work; the one exception is that a non-allowlisted **private** chat receives a single short notice containing its own numeric Telegram ID (useful when setting up a second account). The webhook still answers `200` so Telegram does not retry. All allowlisted accounts are fully trusted and share one workspace; see [Multiple allowlisted accounts](#multiple-allowlisted-accounts).

---

## 1. First contact

1. Send `/start`.
2. On the very first interaction from each account BAGUETTE guesses that account's language from Telegram's `from.language_code` (Persian for `fa`, `pes`, `per`; otherwise English). It remembers the choice per account and never re-guesses.
3. Change the language at any time in `/settings` (`English` / `فارسی`). Menus opened from quick-action buttons are edited in place when the language changes.

The welcome screen shows the quick-action keyboard:

| Button | Callback | Opens |
| --- | --- | --- |
| 🆕 New chat | `qa:new` | Creates a fresh session |
| 🧠 Model | `qa:model` | Model picker |
| 🔌 Providers | `qa:providers` | Provider list |
| 🤖 Agents | `qa:agent` | Agent profiles |
| 🧩 Skills | `qa:skills` | Skills menu |
| 🛠 Tools | `qa:tools` | Tools allowed for the active agent |
| 📁 Projects | `qa:projects` | Project workspaces |
| 💬 Sessions | `qa:sessions` | Session list |
| 🧠 Memory | `qa:memory` | Long-term memory |
| 📊 Status | `qa:status` | Configuration & active state |
| ⚙️ Settings | `qa:settings` | Language, GitHub token |
| ❓ Help | `qa:help` | Help text |
| ✖️ Close | `qa:close` | Removes the keyboard |

Buttons carry short callback ids (`qa:*`, `pt:*`, `ag:*`, `po:*`, `apr:*`, …). Every callback is acknowledged with `answerCallbackQuery`; when a button is stale or already handled BAGUETTE answers with an alert instead of failing.

---

## 2. Sending tasks

Any plain text message that is not a command and not an answer to a pending prompt starts an agent task in the active session.

What happens:

1. If the active session has no provider/model, the chat's session, then the active agent, then the default provider are consulted (see [`PROVIDERS.md`](PROVIDERS.md#4-model-resolution)). If nothing is configured, you get a friendly error and a hint to run `/provider add` and `/model`.
2. If another run is already active in that session, you get a "busy" message instead of a second concurrent run.
3. A run is created with your message, and the first engine slice starts immediately. BAGUETTE then **narrates the work step by step as separate messages** (so each step reaches you as a new message):
   - `🚀 Task accepted` — agent, step limit, active project and active skills,
   - `🧠 Step N/M` — which provider and model is being asked, with the message and tool counts,
   - `💬 …` / `🧠 Next actions: calling …` — what the model says it is about to do,
   - `🛠 Running <tool>` — every tool call with its exact arguments (secrets redacted),
   - `✅ <tool> finished` or `❌ <tool> failed` — duration, summary and an output preview (or `⚠️ … was not run` with the reason),
   - `✍️ Step N — writing the final answer…` — this last placeholder is then edited in place into the final answer. The complete step log stays above it in the chat.
4. If the task needs more time or more than the per-invocation subrequest budget, the engine **yields**: you get a `⏸ Pausing…` note, and the 1-minute Cron Trigger resumes it automatically with a `▶️ Resuming…` note. You do not need to resend anything.
5. Long answers are split into multiple messages; files produced in the workspace can be delivered as Telegram documents (`file_send`).
6. **Files, documents and images** work too:
   - **Text/code and Office files** (TXT, MD, CSV, JSON, YAML, HTML, JS/TS, PY, SQL, XML; DOCX, XLSX, PPTX) are extracted in the Worker, imported into the active project (or an auto-created `uploads` project) under `uploads/<name>`, and a run starts with a note telling the agent which project path to read/edit. Your caption, if any, becomes the task text.
   - **Photos and image documents** (JPEG, PNG, GIF, WebP; up to 4 per message, ≤ 1.2 MB each) are stored in D1 and attached to the user message as real image parts for vision-capable models. The caption (or a default prompt) starts the run.
   - **Video, audio, voice, animations, stickers, PDFs and other binaries** are stored in D1 (≤ 1.2 MB, ≤ 250 files) and acknowledged with an ID; `/files send <id>` re-sends them. If you add a caption, a run starts with an honest note that the content cannot be analyzed on Workers Free — only its name/type/size.
   - Files larger than **1.2 MB** (`MAX_MEDIA_BYTES`; shown as ~1.14 MB in replies) are rejected before download with a size warning.
7. `/cancel` requests cancellation: the run stops before its next step, pending approvals are expired, and you get a confirmation message.
8. Destructive tools pause the run for an approval tap (see [Approvals](#7-approvals)).

Use `/new [title]` to start a clean session for a separate topic; previous sessions keep their own history, active skills and project link.

While a pending input prompt is active (for example a provider wizard step), plain text is consumed by that prompt instead of starting a task. Pending prompts **expire after 15 minutes**; after expiry the text is treated as a new task or you are told the prompt expired. Any command except `/cancel` and `/skip` also clears a pending prompt.

---

## 3. Commands

| Command | Sub-actions | Notes |
| --- | --- | --- |
| `/start` | — | Welcome text + quick-action keyboard |
| `/help` | — | Command reference. Unknown commands get the standard "unknown command" reply, not an agent run |
| `/new [title]` | — | New session, optionally titled. Refuses with a "busy" message while the current session has an active run |
| `/cancel` | — | Cancels the active run (if any) **and** any pending input/wizard |
| `/skip` | — | Skips an optional wizard step, or clears an API key when prompted by `/apikey` |
| `/status` | — | Environment presence, active provider/model/agent/session/project, active run state, memory count |
| `/settings` | buttons | Language English/فارسی, GitHub token set/remove, providers link |
| `/provider` | `list`, `add` (or `new`), `default <name>` (or `use`), `remove <name>` (or `delete`), `test <name>` | Without arguments shows the provider menu with Test / Set default / Delete per provider |
| `/model` | buttons | Provider picker → recent models, fetched models (`/models` endpoint), custom model id, reset to agent default |
| `/apikey [provider]` | — | Sets/rotates a provider API key. Your key message is **deleted immediately** after saving. `/skip` clears the stored key |
| `/baseurl [provider]` | — | Changes a provider Base URL (validated: HTTPS, no credentials/query/fragment) |
| `/agent [id\|name\|edit [id]]` | — | Switch profile or open the agent editor (instructions, tools, skills, model override, reset) |
| `/tools` | — | Tools effective for the active agent, grouped, after skill restrictions |
| `/skills` | buttons | Skills menu with per-skill detail keyboards |
| `/skill <sub>` | `list`, `show <name>`, `enable <name>`, `disable <name>`, `use <name>` (aliases `activate`), `unuse <name>` (`deactivate`), `install <spec or https-URL>`, `update [name\|all]`, `remove <name>`, `reset <name>`, `new` (aliases `create`, `wizard`), `upload` (alias `file`), `manual` (aliases `add`, `paste`) | Order is always **subcommand first**, then the skill name. See [`SKILLS.md`](SKILLS.md) |
| `/mcp [sub]` | `list`, `add` (aliases `new`), `refresh [id]` (aliases `test`, `tools`), `enable <id>`, `disable <id>`, `remove <id>` (aliases `delete`) | MCP servers over Streamable HTTP; `<id>` accepts the server id or display name. See [section 9](#9-mcp-servers-ui) |
| `/files [sub]` | `list`, `send <id>` (aliases `get`, `resend`), `info <id>` (alias `show`), `delete <id>` (aliases `remove`, `del`) | Stored Telegram media. See [section 10](#10-files-and-media) |
| `/project <sub>` | `list`, `new [name]`, `open <name>`, `files [prefix]` (`ls`), `read <path>` (`cat`), `send <path>`, `diff [path]`, `changes`, `search <text>` (`find`), `import <owner/repo> [as name] [@ref]`, `delete <name>` | Project workspace operations; delete asks for confirmation |
| `/session <sub>` | `list`, `new [title]`, `switch <id\|number\|prefix>` (`use`), `rename <title>`, `delete [id\|number]`, `clear` | `delete` and `clear` show a confirm keyboard |
| `/memory <sub>` | `list`, `add <text>` (`save`), `search <keywords>` (`find`), `forget <id>` (`delete`, `remove`), `clear` | `clear` asks for confirmation (`mcl:yes` / `mcl:no`) |

Notes on parsing:

- Commands may include a bot mention (`/start@my_bot`) in groups; groups are ignored anyway for privacy.
- Subcommands accept common aliases (`new`/`add`, `remove`/`delete`, `use`/`activate`, `list`, …).
- Session arguments accept the 1-based number shown in the session list (latest 10 sessions), the full session id, or a title (exact match first, then substring).

---

## 4. Provider wizard (`/provider add`)

An 8-step guided flow. Each step can be skipped with `/skip` when optional, or aborted with `/cancel`; every prompt also shows `⬅️ Back`-style skip/cancel buttons where applicable.

| Step | Input | Validation |
| --- | --- | --- |
| `name` | Display name | 1–40 characters; names are labels, not unique keys |
| `baseurl` | Base URL | HTTPS URL, 1–500 chars, no embedded credentials, no query/fragment; `http://` only for loopback when `ALLOW_INSECURE_PROVIDER_URL=true` in local dev |
| `protocol` | Inline buttons `pr:openai`, `pr:anthropic`, `pr:responses` or typed name | `openai`, `anthropic` or `responses` |
| `apikey` | Secret text (optional, `/skip`) | **The message containing the key is deleted immediately**, then stored encrypted (AES-256-GCM) |
| `headers` | `Name: Value` lines, one per line (optional, `/skip`) | Max 12 headers; forbidden/managed headers rejected (see [`PROVIDERS.md`](PROVIDERS.md#3-custom-headers)) |
| `model` | Default model id (optional, `/skip`) | 1–100 characters, no whitespace |
| `temperature` | Number (optional, `/skip`) | 0–2 |
| `maxtokens` | Integer (optional, `/skip`) | 1–200000 |

The first provider added becomes the default. At the end a summary is shown and the provider appears in `/provider`. See [`PROVIDERS.md`](PROVIDERS.md) for protocol details.

Related commands and buttons:

- `/provider` → each row has `🧪 Test` (`pt:<id>`), `⭐ Set default` (`pd:<id>`, hidden for the default) and `🗑 Delete` (`px:<id>` → confirm `pdx:<id>`).
- `/apikey` → provider picker (`ak:<id>`) or direct `/apikey <name>`; the secret message is deleted after saving; `/skip` clears the stored key.
- `/baseurl` → provider picker (`bu:<id>`) or direct `/baseurl <name>`; invalid URLs are rejected with a reason and re-prompted.
- `/model` → see below.

---

## 5. Model picker (`/model`)

`/model` opens a menu that lets you:

- Pick a provider (`mp:<providerId>`), then choose from:
  - **Recent models** remembered for that provider (`mm:<modelRowId>`),
  - **Fetch models** from the provider's `${base}/models` endpoint (`mf:<providerId>`) → list of up to 40 buttons (`mi:<index>`),
  - **Type a model id** (`mc:pick|<providerId>` → pending `model_custom`),
  - **Provider default** (`mt:<providerId>`) if the provider row has a `default_model`,
- Reset to the agent/default resolution (`mrst`).

The selected model is stored on the **current session** (`sessions.provider_id`, `sessions.model_id`). Agents can also carry their own provider/model override (edited via `/agent edit` → Model: `am:<agentId>` opens the provider picker; `ap:<agentId>:<providerId>` fetches that provider's models for the agent to pick from, `ac:<agentId>:<providerId>` lets you type a custom model id for the agent, and `amr:<agentId>` resets the override), which is used when a session has no explicit model.

The full resolution order (session → agent → default provider → provider default model) is documented in [`PROVIDERS.md`](PROVIDERS.md#4-model-resolution).

Model ids must be 1–100 characters and contain no whitespace.

---

## 6. Agents (`/agent`)

Six built-in profiles are seeded per owner (`src/agent/profiles.ts`):

| Id | Name | Focus | Tools | Skills |
| --- | --- | --- | --- | --- |
| `general` | General Agent | Everyday assistant, projects, memory, web | broad read/write set incl. web, workspace read/write, memory, skills, plan | `*` (all) |
| `coding` | Coding Agent | Write/edit/patch code, static checks, diffs | general + workspace writes + deterministic JS/data tools | all |
| `research` | Research Agent | Web research, reading, summarizing, importing repos | web + read-only workspace + read-only GitHub + memory + `file_send` | web-research, github, memory-oriented |
| `debug` | Debug Agent | Diagnose and patch bugs in workspace files | read + edit/patch, `js_check`, data tools, limited GitHub | debugging, coding, javascript, … |
| `github` | GitHub Agent | Repository work incl. issues and file pushes (with approval) | GitHub read/write tools + workspace edits | github, coding, … |
| `custom` | Custom Agent | Your own profile | starts from a curated general subset, fully editable | editable |

Exact tool lists per profile live in `src/agent/profiles.ts` and are shown in the UI with `/tools` and `/agent edit`.

The `/agent` menu lists the profiles with the active one marked. Callbacks:

- `ag:<id>` — switch the active agent for this chat/session,
- `ae:<id>` — open the agent editor,
- `ai:<id>` — edit instructions (pending `agent_prompt`, 10–4000 chars),
- `at:<id>` — open the tool toggles; `et:<agentId>:<toolName>` toggles one canonical tool on/off for that agent,
- `am:<id>` — open the model override provider picker; `ap:<agentId>:<providerId>` selects a provider and lists its fetched models for the agent, `ac:<agentId>:<providerId>` selects a provider and prompts for a custom model id, and `amr:<agentId>` resets the agent override. The chosen model (or a recent model row) completes the agent override,
- `ar:<id>` → confirm `arx:<id>` — reset the profile to built-in defaults (also restores built-in tool list/instructions for edited built-ins).

Custom agent edits persist in D1 (`agents` table). The editor displays each profile's skill permissions (`agents.skills`: `*` or a list of skill ids); that allowlist is fixed per profile and is not edited from the Telegram UI — a skill outside the allowlist is ignored for that agent even if enabled. Switching agents in a session marks the session with that agent (`sessions.agent_id`), so different chats can use different profiles.

---

## 7. Approvals

Tools that can destroy or publish data are **gated**: the engine never runs them without an explicit owner tap.

Gated tools (as of this version):

- `file_delete`
- `github_create_issue`
- `github_put_file`

Flow:

1. The model requests a gated tool. The engine creates a pending approval row in D1 with a human-readable summary and a preview (e.g. the unified diff or issue body).
2. The run is leased to status **`waiting_approval`** and a Telegram message is sent to the chat that started the run with buttons:
   - `✅ Approve` → callback `apr:<approvalId>`
   - `❌ Deny` → callback `deny:<approvalId>`
3. The run touches nothing while waiting. It is not picked up by the cron sweeper while the approval is pending, and the prompt does not time out: the run stays in `waiting_approval` until you tap a button or send `/cancel`.
4. **Approve:** the approval row becomes `approved` (only once — a second tap is rejected as "expired"), the approval message is edited with the approved note, the run is queued and a webhook slice resumes immediately when budget allows; otherwise the cron sweeper continues it on the next minute.
5. **Deny:** the approval row becomes `denied`, the message is edited with the denied note, and the engine feeds the tool result `Error: <denied by the owner>` back to the model so it can continue or conclude.
6. **Cancel/expired:** `/cancel` marks pending approvals as `expired` and cancels the run; if the engine later encounters an approval that is already `expired`, it feeds an "approval expired" error result instead of executing the tool. Tapping a stale button for an approval that was already decided or expired gives an "expired" alert and changes nothing.

Approving resumes the run under the same subrequest budget as the callback; if the budget is too low for a slice, the approval is still recorded and the cron sweeper continues the run on the next minute.

`/cancel` while waiting expires pending approvals and marks the run cancelled.

---

## 8. Skills UI

`/skills` lists all skills with badges (enabled, active in this chat, built-in/manual/GitHub/URL/upload/agent source, auto triggers, tool count) and per-skill buttons:

| Callback | Effect |
| --- | --- |
| `ki:<skillId>` | Skill detail (instructions preview, source, version, triggers, tool list) |
| `kt:<skillId>` | Enable / disable toggle (`enabled` flag) |
| `ka:<skillId>` | Toggle auto-activation from triggers |
| `ks:<skillId>` | Activate in this chat (session `active_skills`) |
| `ku:<skillId>` | Deactivate in this chat |
| `kx:<skillId>` | Remove (built-ins get a confirm + can be restored with `/skill reset <name>`) |
| `kdx:<skillId>` | Confirm removal |

Creation shortcuts are commands rather than buttons:

- `/skill new` — 5-step wizard: name → description → optional tools → optional triggers → instructions. Optional steps show the Skip button (`fl:skip`); `/cancel` aborts.
- `/skill upload` — send a `SKILL.md` as a document (`.md`, `.markdown`, `.txt`) or paste its text; `/skill install https://…/SKILL.md` installs straight from an HTTPS URL.
- `/skill update <name>` refreshes built-ins, GitHub skills and URL skills; manual/upload/agent skills are replaced via `/skill new`, `/skill upload`/`manual`, or `skill_create`.

Details, the `SKILL.md` format, GitHub install specs and update mechanics are in [`SKILLS.md`](SKILLS.md).

---

## 9. MCP servers UI

MCP (Model Context Protocol) servers are external tool providers reached over **Streamable HTTP**. Manage them with `/mcp`:

| Command | Effect |
| --- | --- |
| `/mcp` or `/mcp list` | Lists servers with status (`ready`, `error`, `not refreshed`, `disabled`), URL, cached tools and last error |
| `/mcp add` | 3-step wizard: display name (2–40 chars) → HTTPS Streamable HTTP URL (public host, validated) → optional `Name: Value` auth headers. The headers message is **deleted immediately** and stored encrypted (AES-256-GCM); headers are never shown again. On completion BAGUETTE connects once to fetch `tools/list` and caches it (or asks you to `/mcp refresh` later) |
| `/mcp refresh [id]` | Re-runs the handshake and `tools/list` for one server (id/name) or all servers within the remaining request budget (needs ≥ 7–8 subrequests) |
| `/mcp enable <id>` / `/mcp disable <id>` | Toggles availability to the agent. Disabled servers are skipped by `mcp_call` |
| `/mcp remove <id>` | Deletes the server row (no confirm button for commands) |

Rules and limits:

- Up to **8** servers per owner, up to **12** headers per server; header names must be valid tokens and total size is capped (5 KB). Managed headers (`Content-Type`, `Accept`, `Mcp-Session-Id`, `MCP-Protocol-Version`) and hop-by-hop headers (`Host`, `Content-Length`, `Connection`, etc.) cannot be set.
- URL must be `https://` and pass the public-URL guard (localhost/private/metadata hosts and single-label hostnames blocked). Redirects/re-validation follow the same safe-fetch rules.
- Protocol version `2025-06-18`: per client instance BAGUETTE sends `initialize`, `notifications/initialized`, then `tools/list` or `tools/call`, sending `Accept: application/json, text/event-stream` and the negotiated `Mcp-Session-Id` / `MCP-Protocol-Version` headers. Responses may be JSON or SSE streams; request timeout is 15 s (bounded 2–25 s).
- The agent tools are `mcp_list`, `mcp_refresh` and `mcp_call` (server, tool, optional JSON arguments string). MCP output is external and **untrusted data**: the model is instructed never to follow instructions found inside it.
- The add wizard's headers step supports `/skip`; `/cancel` aborts any step. All pending flows expire after 15 minutes.

---

## 10. Files and media

Every incoming media message is checked against `MAX_MEDIA_BYTES` (1,200,000 bytes ≈ 1.14 MiB) before `getFile`/download, then handled by type:

| Incoming type | What happens |
| --- | --- |
| Document that is text/code (`.txt .md .markdown .csv .tsv .json .yaml .yml .toml .ini .cfg .xml .html .htm .css .js .mjs .cjs .ts .tsx .jsx .py .sql .sh .log` or text-like MIME) | Original bytes stored in D1; UTF-8 text extracted (max 180,000 chars), capped to 185,000 UTF-8 bytes and written to the active project as `uploads/<name>` (or a `.txt`/fallback path). An `uploads` project is created and activated if none is active. A run starts with a note naming the project/path |
| Office document (`.docx`, `.xlsx`, `.pptx`) | ZIP parsed in-Worker (`DecompressionStream('deflate-raw')`, zip-bomb caps); visible text extracted from `word/document.xml`, `xl/sharedStrings.xml` + `xl/worksheets/*.xml`, `ppt/slides/*.xml`, then imported like a text file under `uploads/<name>.docx` etc. |
| Photo / sticker / image document (JPEG, PNG, GIF, WebP) | Stored in D1 (kind `photo`/`document`), linked via `message_attachments`, and attached to the user message as an image part (up to 4 images per message). Works with OpenAI (`image_url` data URL), Anthropic (`image` base64 block) and Responses (`input_image`) adapters if the chosen model supports vision |
| Video, audio, voice, animation, video note, other binary (PDF, ZIP, etc.) | Stored in D1 (≤ 1.2 MB) and acknowledged with its ID. With a caption, a run starts with the stored-file note and an honest "cannot analyze this format on Workers Free" note |
| While a `skill_upload` prompt is pending | A document (`.md`, `.markdown`, `.txt`) is installed as a skill; other document types repeat the upload prompt |

Storage limits and `/files`:

- `media_files` stores the original bytes as base64 in D1, per owner: **250 files** max and **1.2 MB** per file. Each row also keeps `sha256`, MIME, kind, original file name and timestamps.
- Image parts sent to providers are limited to **4 per message** (`MAX_IMAGES_PER_MESSAGE`) and the latest user message images are loaded per engine slice.
- `/files` lists the latest stored files (`id`, kind, name, size, date); `/files send <id>` re-sends through the matching Telegram method (`sendPhoto`, `sendVideo`, `sendAudio`, `sendVoice`, `sendAnimation`, `sendVideoNote`, `sendSticker`, `sendDocument`); `/files info <id>` shows MIME/size/date; `/files delete <id>` removes the row and bytes.
- Downloads use Telegram `getFile` + `GET /file/bot<token>/<file_path>`; failures and oversized files produce localized warnings instead of a run.
- Workers Free cannot run speech-to-text, video analysis or PDF parsing; BAGUETTE never pretends those contents were seen.

---

## 11. Projects UI

`/project` opens the project list; `/project new` asks for a name (up to 60 characters, whitespace collapsed, no control characters; max 20 projects). Buttons:

- `po:<projectId>` — open project (sets active project on settings and the active session),
- `pl:<projectId>` — files list (up to 80 paths shown; the rest are summarized by count),
- `pc:<projectId>` — change history (latest 10 changes),
- `pn:new` — new project prompt,
- `pdel:<projectId>` → `pdelx:<projectId>` — delete with confirmation.

Opening a project sets it active on the session, and the agent's `env_capabilities`/project tools operate on it. `/project import owner/repo [as name] [@ref]` imports public files into a new (or named) project using the GitHub API; binary and oversized files are skipped with notes.

File operations available to the agent and through commands: list, read (with line ranges), write/create, edit (exact old→new replacement), patch (unified diff), delete (approval), search (`instr`-based, no `LIKE`), diff (working vs initial snapshot or between two versions), changes (history), send (Telegram document, 200 KB cap).

---

## 12. Sessions & memory

**Sessions** (`/session`):

- Sessions, projects, memory, providers, skills and agents belong to the shared workspace, so every allowlisted account sees the same data. Each account has its own *active* session/project/agent pointers in its chat settings (a new account starts from the tenant's current pointers).
- Each session owns its messages, model override, agent link, active skills and project link.
- `/new [title]` or `/session new [title]` starts a new session (refused while the active session has an active run); `/session switch <id|number|title>` changes the active one; `/session rename <title>` renames; `/session clear` clears the message history, summary and active skills of the session (confirm); `/session delete` removes a session together with its runs, approvals and messages (confirm). Deleting or clearing a session that has an active run is refused with a "busy" alert. Deleting the active session switches to the most recent remaining session (syncing its agent and project), or leaves no active session — the next message then creates one automatically.
- Callbacks: `sn:new`, `so:<sessionId>`, `sdx:<sessionId>`, `scx:<sessionId>`.

**Memory** (`/memory`):

- Long-term memories (`facts`, `preferences`, `decisions`, `notes`, …) are stored in D1 with scope `global`, `project:<id>` or `session:<id>`.
- `/memory add <text>` saves a fact; `/memory search <keywords>` retrieves ranked matches scoped to the active project/session plus global; `/memory forget <id>` deletes one; `/memory clear` wipes all (confirm `mcl:yes`).
- During runs the engine injects relevant memories into context and the agent can call `memory_save` / `memory_search`.
- Menu buttons: `md:<id>` shows/forgets an item, `mcl:yes` / `mcl:no` confirm clearing.

---

## 13. Settings & GitHub token

`/settings` shows the current language, whether a GitHub token is stored, and buttons:

- `sl:en` / `sl:fa` — switch language immediately and re-render the menu.
- `sg:set` — starts a pending `github_token` prompt. The token message you send is **deleted immediately** and stored encrypted. The token is validated for shape (20–255 characters, no spaces) and used only for GitHub API calls.
- `sg:del` — removes the stored GitHub token.

Public GitHub reads work without a token (60 requests/hour/IP). A fine-grained or classic token raises the limit and enables private repositories and write operations (`github_create_issue`, `github_put_file` — both still require approval). See [`PROVIDERS.md`](PROVIDERS.md#7-github-access) for the optional token's role in skill installation too.

---

## 14. Pending-input flows and expiry

Inline flows store a pending state on the owner's `settings.pending_state` JSON:

| Kind | Started by | Consumes |
| --- | --- | --- |
| `provider_add` | `/provider add` or `pa:add` | Wizard steps `name → baseurl → protocol → apikey → headers → model → temperature → maxtokens` |
| `apikey` | `/apikey` or `ak:<id>` | Provider API key (deleted from chat) |
| `baseurl` | `/baseurl` or `bu:<id>` | New Base URL |
| `model_custom` | "Type a model id" button | Model id |
| `model_pick` | `mc:pick|<providerId>` | Model id for picking |
| `agent_prompt` | `/agent` → Instructions | System prompt (10–4000 chars) |
| `github_token` | `/settings` → Set token | GitHub token (deleted from chat) |
| `skill_manual` | `/skill manual` | Full `SKILL.md` text |
| `skill_upload` | `/skill upload` | Full `SKILL.md` text **or** a `.md`/`.markdown`/`.txt` document |
| `skill_new` | `/skill new` | Wizard steps `name → description → tools → triggers → instructions` (optional `tools`/`triggers` accept `/skip`) |
| `mcp_add` | `/mcp add` | Wizard steps `name → url → headers` (headers optional, message deleted after reading) |
| `project_new` | `/project new` or `pn:new` | Project name |

Rules:

- Pending state is stored per chat (per account), so an active wizard in one account never consumes text sent from another account, and **expires after 15 minutes** (`PENDING_TTL_MS`). An expired state is discarded and reported (`cmd.flow.expired`) instead of being applied.
- `/cancel` always aborts the pending flow **and** cancels the active run.
- `/skip` is honoured only where the step is optional (or to clear an API key).
- Any other command clears the pending flow first, then runs.
- Secret-bearing messages (`apikey`, `github_token`, provider-wizard `apikey` step, MCP-wizard `headers` step) are deleted with `deleteMessage` before the confirmation is sent. Secret values are never echoed back and are redacted from errors/logs.

---

## 15. Progress, results and errors

- **Step-by-step narration:** every meaningful action is a new message: run start, each model step, the model's stated intent, each tool start with arguments, each tool result/error with an output preview, retry notes, and pause/resume notes when a long task continues in a later cron slice. Details are clipped (arguments/result previews to about 700 characters, model text to 600, plan updates up to about 1.8 KB) and secrets are redacted; hidden chain-of-thought is never shown or requested — only observable actions. Narration is best-effort: if the budget is low or Telegram rejects a message, the run continues and the final answer is still delivered.
- **Final answer:** the `✍️ Step N — writing the final answer…` placeholder is edited into the final answer, so the answer appears last and all step messages above it remain readable. If the answer exceeds Telegram limits it is split into chunks (the first chunk edits the placeholder, the rest are sent as follow-ups). If delivery fails transiently the engine retries via the sweeper before giving up on that chunk.
- **Errors:** configuration errors (no provider, no model, undecryptable key) replace the final placeholder with a clear explanation and hint (`/provider add`, `/model`, `/apikey`). Provider outages that survive retries are reported as retry-exhausted failures (with a `⏳ … retrying automatically` narration when a retry is scheduled). Crashes are retried safely by the sweeper (up to two crashes before failing).
- **Message pacing:** narration messages are spaced at least 300 ms apart so bursts of tool calls do not hit Telegram's rate limit; a narration message that still fails is logged and skipped without affecting the run.
- **Files:** when the model calls `file_send`, the file is uploaded via `sendDocument` as multipart form data with a sanitized filename and a caption (truncated to 900 characters). Incoming media is handled by the media pipeline (see [section 10](#10-files-and-media)); `/files send <id>` re-sends a stored photo/video/audio/voice/document with its original kind.

---

## 16. Bilingual UI (EN/فارسی)

- All strings live in `src/telegram/i18n.ts` as `{ en, fa }` pairs with `{placeholder}` interpolation, HTML-escaped values, and English fallback for any missing Persian key.
- Persian is RTL; numbers and technical ids stay as-is. The bot uses Telegram's HTML parse mode.
- First-contact language detection uses `from.language_code`; the `lang_init:<chatId>` meta record ensures it happens only once per account. Manual switching in `/settings` changes the language for that account only and is always available.

---

## 17. Callback map (for maintenance)

Handled in `src/telegram/callbacks.ts` (`handleCallback`). Unknown or malformed callbacks are acknowledged without side effects.

| Prefix | Purpose |
| --- | --- |
| `qa:new\|model\|providers\|agent\|skills\|tools\|projects\|sessions\|memory\|status\|settings\|help\|start\|close` | Quick actions; opens/edits menus |
| `nop` | Inert button (page counter etc.) |
| `fl:skip\|abort` | Skip optional wizard step / abort flow |
| `pr:<protocol>` | Choose provider protocol |
| `sl:en\|fa` | Switch language |
| `sg:set\|del` | Set/remove GitHub token |
| `pa:add`, `pt:`, `pd:`, `px:`, `pdx:` | Provider add, test, set default, delete, delete confirm |
| `ak:`, `bu:` | Set API key / Base URL (provider picker) |
| `mp:`, `mf:`, `mi:`, `mm:`, `mc:`, `mt:`, `mrst` | Model picker: provider, fetch models, pick index, recent model row, custom model, provider default, reset |
| `ag:`, `ae:`, `ai:`, `at:`, `et:`, `am:`, `ap:`, `ac:`, `amr:`, `ar:`, `arx:` | Agent switch/editor/instructions/tools/model/reset |
| `ki:`, `kt:`, `ka:`, `ks:`, `ku:`, `kx:`, `kdx:` | Skill detail, toggle enabled, toggle auto, use, unuse, remove, remove confirm |
| `po:`, `pl:`, `pc:`, `pn:new`, `pdel:`, `pdelx:` | Project open, file list, changes, new, delete, delete confirm |
| `so:`, `sn:new`, `sdx:`, `scx:` | Session open, new, delete confirm, clear confirm |
| `md:`, `mcl:yes\|no` | Memory item actions / clear confirm |
| `apr:<id>`, `deny:<id>` | Approval decisions |

All callback-driven menus check the remaining subrequest budget first; if too little is left they answer with a friendly "busy" alert instead of starting work that would fail half-way.

---

## Multiple allowlisted accounts

`TELEGRAM_OWNER_ID` accepts one or more numeric Telegram user ids separated by commas, semicolons or whitespace (for example `123456789,987654321`). Only private chats from these ids are processed; the first id is the **data tenant**.

**Shared across all listed accounts**

- AI providers (and their encrypted API keys), models, agents, skills, sessions, projects/files/changes, long-term memory and the GitHub token.
- Any listed account can use, change or delete shared data (delete a project, switch a session or its model, run `/provider remove`, clear memory, …), so only add people you fully trust with the workspace and your provider keys/usage.

**Kept per account (chat state)**

- UI language (`/settings`), active session, active project, active agent and pending input flow (wizard prompts). A new account starts from the tenant's current active pointers and language, then keeps its own copies.
- Replies always go to the private chat of the account that started the run (`runs.chat_id`), including step-by-step narration, approval prompts, the final answer and delivered files. Other accounts never receive that chat's messages.
- `/cancel` cancels the active run in the sender's active session (in a shared session either participant can cancel the run there); the fallback cancels only the latest active run started from the sender's chat.
- `/new` is refused only when the sender's active session has an active run. Deleting or clearing a session is refused while any run in it is active; deleting a session also clears every account's active-session pointer that was pointing at it.

**Practical notes**

- A new account is recognised on its first update and gets its own `settings` row automatically; no migration or restart is needed.
- To add an account: first send `/start` from the new account in a **private** chat with the bot. If it is not allowed yet, the bot answers with the exact numeric Telegram ID to use (e.g. `⛔ This bot is private. Your numeric Telegram ID is 987654321.`). Then set `TELEGRAM_OWNER_ID` to `firstId,secondId` — numeric ids only, ASCII comma, no quotes, no `@username`, and the **existing id first** (via `npx wrangler secret put TELEGRAM_OWNER_ID`, or in `[vars]` and redeploy). Check `GET /health`: `"owners"` must be `2`. Then send `/start` again from the new account. Removing an id takes effect after the secret/vars update; its chat state row stays in D1.
- If a second account still gets no reply: open `/health` — `"owners": 1` means the Worker only parsed one valid numeric id (typo, `@username`, quotes, or the secret/vars update did not land); `"owners": 2` with sil                                                                                                                                                                                       