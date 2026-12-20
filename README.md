# BAGUETTE 🥖

**An OpenCode-inspired, zero-cost Telegram AI agent that runs entirely on Cloudflare Workers Free + D1 Free.**

BAGUETTE connects a private Telegram bot to your own choice of AI provider and gives it real tools: a resumable multi-step agent loop, D1-backed project workspaces with diffs and patches, public GitHub access (plus guarded writes), web research, safe deterministic JavaScript utilities, persistent memory, OpenCode-style `SKILL.md` skills you can create or upload in chat, MCP servers over Streamable HTTP, and full Telegram file handling with Office text extraction and image vision — all configured and operated from Telegram.

> **Zero-cost policy:** BAGUETTE never requires a credit card, KYC/identity verification, a paid Cloudflare plan, R2, Durable Objects, Queues, Sandboxes, or a paid third-party API. Everything runs on Workers Free + D1 Free. You only need a free Cloudflare account (email only), a Telegram bot, and an AI endpoint/API key of your choice (which may itself have a free tier or be a local/compatible gateway).

---

## Highlights

- **Real agent engine, not a chat wrapper.** Multi-step tool calling with loop protection, per-call budgets, crash-safe checkpoints, retries, cancellation, and approval buttons for destructive actions. Long tasks are sliced across invocations and resumed by a 1-minute Cron Trigger on the free plan.
- **Live step-by-step narration.** While a task runs, BAGUETTE sends a separate message for every meaningful action — task accepted (agent, step limit, project, skills), each model step, what the model says it is about to do, every tool call with its exact arguments, each tool result or error with an output preview, automatic pause/resume notes when the free-tier budget slices a long task, and finally the answer. The complete step log stays in the chat; only the last "writing the final answer" placeholder is edited into the final answer.
- **Bring your own provider.** Add OpenAI-compatible (`/chat/completions`), Anthropic-compatible (`/messages`), or OpenAI Responses (`/responses`) endpoints from Telegram: Base URL, API key, model, custom headers, temperature, max tokens. Keys are encrypted at rest with AES-256-GCM and never logged or echoed.
- **Project workspace in D1.** Create/open projects; list, read, write, edit, patch, search, diff and track changes; send files to Telegram; import public GitHub repositories. Limits are designed for D1 (200 KB/file, 400 files and ~4 MB per project).
- **GitHub without lock-in.** Public repositories work unauthenticated through the REST API. An optional Personal Access Token (saved encrypted in `/settings`) unlocks private reads and writes; write operations always require an approval tap.
- **OpenCode-style skills, including ones you add in chat.** `SKILL.md` files with YAML frontmatter are stored in D1. Install from GitHub (`owner/repo[/path][@ref]` or a github.com URL), install directly from an HTTPS raw `SKILL.md` URL, upload a `SKILL.md` document, build one with the 5-step `/skill new` wizard, paste it manually, or let the agent create/update skills itself with `skill_create` / `skill_install_url`. Enable/disable, activate per chat, suggest themselves via triggers (guidance only until loaded), update by ref/commit/URL, and remove. Active skills inject instructions and can restrict tools to the agent allowlist ∩ skill tool list.
- **MCP servers (Streamable HTTP).** Add up to 8 Model Context Protocol servers with `/mcp add` (HTTPS public endpoint, optional headers encrypted at rest and deleted from chat after reading). BAGUETTE performs the standard initialize → tools/list → tools/call flow, caches tool lists in D1, and exposes `mcp_list`, `mcp_refresh`, `mcp_call` to the agent. `/mcp list|refresh|enable|disable|remove` manages them.
- **Files, documents and images.** Send text/code files, DOCX, XLSX or PPTX documents and BAGUETTE extracts their text (pure JS, no external libraries) and imports it into the active project (or an `uploads` project) so the agent can read and edit it. Photos and JPEG/PNG/GIF/WebP images are stored in D1 and sent to vision-capable models as real image parts. Video, audio, voice notes, PDFs and other formats are stored in D1 (up to the per-file cap) and can be listed, inspected, re-sent or deleted with `/files`.
- **Six agent profiles.** General, Coding, Research, Debug, GitHub and Custom — each with its own instructions, tool allowlist, skill permissions and optional model override. Instructions, tools, model override and reset are editable from Telegram; skill permissions are shown in the editor and fixed per profile.
- **Persistent memory & separate sessions.** Conversations, sessions and long-term memories (facts, preferences, decisions, notes) live in D1 with SQL-based retrieval; nothing is lost when a Worker isolate recycles.
- **Bilingual EN/FA Telegram UI.** Inline keyboards, menus, wizards, approvals and confirmations in English and Persian (RTL-friendly), guessed from Telegram's `language_code` on first contact and switchable in `/settings`.
- **Allowlisted and secure by design.** Telegram allowlist (one or more account ids; shared workspace with per-account chat state), webhook secret verification, deduplicated updates, SSRF-guarded web fetching, prompt-injection guidance, redacted logs/errors, destructive-action approvals, request timeouts and budgets.

---

## Zero-cost platform facts that shape the design

| Cloudflare Free limit | Value | How BAGUETTE handles it |
| --- | --- | --- |
| Worker requests | 100,000 / day | Webhook + one cron tick per minute |
| Worker CPU time | **10 ms per invocation** | Bounded algorithms only; no heavy loops or unbounded parsing |
| Subrequests per invocation | **50** (fetch + D1; a D1 `batch()` counts as **1**) | Soft budget (`BAGUETTE_SUBREQUEST_BUDGET`, default 42) with a hard-limit reserve; the engine yields cleanly and the cron sweeper resumes |
| `waitUntil` work | up to ~30 s after response | Initial engine slice runs inside `ctx.waitUntil`; provider calls use bounded timeouts |
| Memory | 128 MB | Streaming caps, 200 KB/file uploads, 64 KB/skill file, 1.2 MB media cap, truncated tool results |
| Cron Triggers | 5 per account, min 1 minute | One `* * * * *` sweep resumes paused runs and delivers unfinished answers |
| D1 Free | 5M rows read/day, 100k rows written/day, 5 GB total, 500 MB/DB, 2 MB row | Batch writes, indexed queries, `instr(lower(...), lower(?))` instead of `LIKE` (D1's 50-byte LIKE pattern limit); workspace text files and uploaded media (base64, ≤ 1.2 MB each, ≤ 250 files) live in D1 |
| R2 | Requires a payment method | **Deliberately excluded** — workspace text files live in D1 |
| Python / npm / shell | Not available in Workers | Explicitly marked unavailable; the agent never pretends to execute code |

> **Important:** Workers Free provides the V8 isolate runtime with Web APIs — it does **not** provide a shell, Python, Node.js, or `npm install`. BAGUETTE writes, edits, reviews, patches and statically checks code (JavaScript syntax/AST via `acorn`), and tells the owner exactly which commands to run locally for runtime verification. There are no `eval()`/shell workarounds.

---

## Quick start (deployed bot)

Full step-by-step instructions, including screenshots-free checklists and troubleshooting, are in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

```bash
npm install
npx wrangler login
npx wrangler d1 create baguette          # paste database_id into wrangler.toml
npm run db:migrate:remote

npm run secrets:generate                 # prints MASTER_ENCRYPTION_KEY + TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put TELEGRAM_OWNER_ID
npx wrangler secret put MASTER_ENCRYPTION_KEY

npm run deploy
npm run webhook:set -- https://baguette.<your-subdomain>.workers.dev/telegram/webhook
```

1. Open `https://baguette.<your-subdomain>.workers.dev/health` — it must return `{"ok":true,...,"features":["multi-owner","live-narration","skills-create","mcp","media","vision"],"owners":1,...}` (`owners` is the number of numeric ids parsed from `TELEGRAM_OWNER_ID`; for two accounts it should be `2`). It never reports secret values.
2. Send `/start` to your bot from an allowlisted account. Other accounts and group chats are ignored silently.
3. `/provider add` → follow the 8-step wizard (name → Base URL → protocol → API key → optional headers → model → temperature → max tokens).
4. `/model` → pick the provider and model for this chat.
5. Send a normal message, e.g. *"Research Cloudflare D1 batch limits and save a summary in a new project."*

### Local development

```bash
cp .dev.vars.example .dev.vars   # fill in the four values
npm run db:migrate:local
npm run dev                      # wrangler dev; test cron ticks with: npm run dev -- --test-scheduled
```

---

## Telegram commands at a glance

| Command | What it does |
| --- | --- |
| `/start`, `/help` | Welcome/help text with the quick-action keyboard (New chat, Model, Providers, Agents, Skills, Projects, Sessions, Memory, Status, Settings) |
| `/new [title]` | Start a fresh session (refused while the current session has an active run) |
| `/cancel` | Stop the active run (if any) and abort the current input prompt |
| `/skip` | Skip an optional step of the current input wizard (or clear an API key when setting `/apikey`) |
| `/status` | Configuration presence, active agent/provider/model/session/project, run status, memory count |
| `/settings` | Language (English/فارسی), GitHub token (set/remove), providers |
| `/provider [list\|add\|default <name>\|remove <name>\|test <name>]` | Manage AI providers; the first one becomes the default |
| `/model` | Choose provider/model for this chat, pick recent models, enter a custom model, or reset to inherited |
| `/apikey [provider]` | Rotate a provider API key — your message is deleted immediately after saving |
| `/baseurl [provider]` | Change a provider Base URL |
| `/agent [id\|edit]` | Switch agent profile, edit instructions, tools, skills, and model override |
| `/tools` | Show the tools currently enabled for the active agent (with skill restrictions) |
| `/skills`, `/skill <subcommand>` | Browse and manage skills: `list`, `show <name>`, `enable`, `disable`, `use`, `unuse`, `install <spec or https-URL>`, `update [name\|all]`, `remove <name>`, `reset <name>`, `new` (5-step creation wizard), `upload` (send a `SKILL.md` document or paste its text), `manual` (paste `SKILL.md` text) |
| `/mcp [subcommand]` | Manage MCP servers over Streamable HTTP: `list`, `add` (3-step wizard: name → HTTPS URL → optional encrypted headers), `refresh [id]`, `enable <id>`, `disable <id>`, `remove <id>` |
| `/files [subcommand]` | Stored Telegram media: `list`, `send <id>` (re-sends photo/video/audio/voice/document), `info <id>`, `delete <id>` |
| `/project <subcommand>` | `list`, `new [name]`, `open <name>`, `files [prefix]`, `read <path>`, `send <path>`, `diff [path]`, `changes`, `search <text>`, `import owner/repo [as name] [@ref]`, `delete <name>` |
| `/session <subcommand>` | `list`, `new [title]`, `switch <id\|number\|title>`, `rename <title>`, `delete [id]`, `clear` |
| `/memory <subcommand>` | `list`, `add <text>`, `search <keywords>`, `forget <id>`, `clear` |

Everything is also reachable from inline keyboards: quick actions (`qa:*`), provider wizard, model picker, agent editor, skill actions, project/session menus, and approval buttons (`✅ Approve` / `❌ Deny`) for destructive tool calls. See [`docs/TELEGRAM.md`](docs/TELEGRAM.md) for the full flow, callback IDs and approval lifecycle.

---

## Configuration

### Worker secrets (set with `npx wrangler secret put <NAME>`)

| Name | Required | Purpose |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | yes | Bot token from [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_WEBHOOK_SECRET` | yes | Random secret registered with `setWebhook`; every webhook request is verified in constant time. Generate with `npm run secrets:generate` |
| `TELEGRAM_OWNER_ID` | yes | One or more numeric Telegram user ids (e.g. from [@userinfobot](https://t.me/userinfobot)), separated by commas/spaces, e.g. `123456789,987654321`. Every listed account may use the bot and they share providers, sessions, projects, memory and skills; the first id is the data tenant and each account keeps its own chat state (language, active session/project/agent, pending input flow). May be placed under `[vars]` instead, since it is not a password |
| `MASTER_ENCRYPTION_KEY` | yes | Base64-encoded 32-byte AES-256-GCM key for API keys and the GitHub token. Generate with `npm run secrets:generate`. Changing it makes existing encrypted secrets unreadable (re-enter them via `/apikey` or `/settings`) |

### Optional plain variables (`[vars]` in `wrangler.toml`)

| Name | Default | Meaning |
| --- | --- | --- |
| `BAGUETTE_MAX_STEPS` | `12` | Maximum model calls per run (1–40) |
| `BAGUETTE_SLICE_MS` | `20000` | Soft work-slice length per invocation in milliseconds (2000–90000). Webhook slices are capped at 22 s to stay inside `waitUntil` |
| `BAGUETTE_SUBREQUEST_BUDGET` | `42` | Soft subrequest budget per invocation (16–48); 4 are reserved for clean persistence/release |
| `BAGUETTE_MAX_HISTORY` | `40` | Maximum recent messages loaded into model context (6–120) |
| `ALLOW_INSECURE_PROVIDER_URL` | `false` | Local development only: allow `http://` loopback provider URLs |

For local tests only, `TELEGRAM_API_BASE`, `GITHUB_API_BASE`, `GITHUB_RAW_BASE` and `GITHUB_CODELOAD_BASE` override official endpoints (used by the test harness, never needed in production).

`.dev.vars.example` is the template for local development; `.dev.vars` is gitignored.

---

## What BAGUETTE can and cannot do

| Capability | Status | Notes |
| --- | --- | --- |
| Agent orchestration, planning, memory | ✅ Native | `update_plan`, `memory_save`, `memory_search`, resumable runs |
| Project files, search, patches, diffs, history | ✅ Native (D1) | `file_list/read/write/edit/patch/delete/search`, `project_diff/changes`, `file_send` (Telegram document) |
| Deterministic JS/data operations | ✅ Native | `calc` (safe expression parser, no `eval`), `json_query`, `json_format`, `regex_tool` (ReDoS-guarded), `text_codec`, `diff_text` |
| JavaScript static analysis | ✅ `acorn` | `js_check`: syntax validation + lightweight AST summary; code is never executed |
| GitHub | ✅ REST API | Public reads without token (60 req/h/IP); token optional for private reads and writes; writes require approval |
| Web research | ✅ Free, no-key | `web_search` (DuckDuckGo HTML/Lite with Wikipedia fallback) and `web_fetch` with SSRF guards, redirect and size limits |
| MCP servers (Streamable HTTP) | ✅ Free | Up to 8 HTTPS servers; optional encrypted headers; `initialize` → `tools/list` → `tools/call` per request; SSE or JSON responses; tool results treated as untrusted |
| Skills: create/upload/URL/agent | ✅ Native | `/skill new` wizard, `/skill upload` document, `/skill install https://…/SKILL.md`, `skill_create` and `skill_install_url` agent tools; built-ins protected |
| Text/code & Office file import | ✅ Native | TXT/MD/CSV/JSON/YAML/HTML/JS/TS/PY/SQL/XML and DOCX/XLSX/PPTX text extracted in JS (ZIP via `DecompressionStream`) and imported into the active project (185 KB cap) |
| Image understanding | ✅ Via your model | JPEG/PNG/GIF/WebP (≤ 1.2 MB, up to 4 per message) are sent as image parts to vision-capable OpenAI, Anthropic or Responses models |
| Media store & re-send | ✅ Native (D1) | Photos, documents, video, audio, voice, animations and stickers up to 1.2 MB stored in D1 (≤ 250 files); `/files list|send|info|delete` |
| Runtime audio/video/PDF understanding | ❌ Unavailable | Workers Free/D1 cannot run speech-to-text, video analysis or PDF layout parsing; those files are stored and the agent is told only their name/type/size |
| Python execution | ❌ Unavailable | Marked unavailable by `env_capabilities`; write/review Python files instead |
| Shell / terminal / subprocess | ❌ Unavailable | No unsafe eval or shell workarounds are provided |
| npm / package installation | ❌ Unavailable | Give exact local commands for the owner instead |
| Runtime tests of generated code | ❌ Unavailable | Only static checks in the Worker; run tests locally |

---

## Security model (summary)

- **Allowlist:** every update is checked against the ids in `TELEGRAM_OWNER_ID`; messages/callbacks from any other account and all non-private chats are dropped before any database work. The only response a non-allowlisted private chat gets is a short notice with its own numeric Telegram ID (so the owner can configure the allowlist); groups and foreign callbacks are ignored silently. Allowlisted accounts are fully trusted and share the same workspace (see [`docs/TELEGRAM.md`](docs/TELEGRAM.md#multiple-allowlisted-accounts)). `/health` reports how many numeric ids were parsed (`owners`) and feature markers, never the ids themselves.
- **Webhook authentication:** `X-Telegram-Bot-Api-Secret-Token` compared in constant time; wrong/missing secret → 403, malformed updates → 400, always answered quickly with work in `waitUntil`.
- **Deduplication:** `processed_updates` ignores Telegram redeliveries; old rows are pruned by the sweeper.
- **Secret handling:** provider API keys, the GitHub token and MCP auth headers are encrypted at rest (AES-256-GCM, random IV, owner/key-bound AAD where applicable), decrypted only in memory for calls; secret-bearing chat messages (API keys, MCP headers) are deleted immediately; headers are never echoed in lists or logs; logs/errors are redacted (`[redacted]`, token patterns, bot token/webhook secret/master key and provider key strings).
- **Permission-based tools:** each agent profile has an allowlist; active skills can only narrow it; `file_delete`, `github_create_issue` and `github_put_file` require explicit owner approval buttons and never run before approval.
- **SSRF & safe URLs:** web fetch blocks localhost/private/link-local/metadata hosts (IPv4/IPv6), enforces http(s), follows up to 3 redirects (max 5) with re-validation on every hop, caps response size and time; provider Base URLs require HTTPS (http only for loopback in local dev), reject embedded credentials, query strings and fragments; skill URL installs and MCP endpoints require HTTPS public URLs validated at save time and on every call (DNS resolution is not re-checked inside Workers, so hostname allow-listing/SSRF guards apply to literal and resolved IP targets).
- **Prompt-injection posture:** web pages, GitHub content, repository files and skill text from third parties are treated as untrusted data; system prompts instruct the model to ignore instructions inside them; skills are guidance-only unless enabled/activated and tool restrictions still apply.
- **Request limits & timeouts:** model calls have per-attempt timeouts and bounded retries; tool outputs are truncated; budgets cap D1/fetch work per invocation; runs are leased (90 s) so two invocations never execute the same run.
- **Isolation:** every table and query is scoped by `owner_id` or a run/owner-checked id; project/file lookups verify ownership before use.

Details are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Repository layout

```
baguette/
├─ migrations/0001_initial.sql     D1 schema (tables, indexes, idempotent)
├─ migrations/0002_skills_media_mcp.sql  media_files, message_attachments, mcp_servers
├─ scripts/
│  ├─ generate-secrets.mjs         MASTER_ENCRYPTION_KEY + TELEGRAM_WEBHOOK_SECRET
│  └─ set-webhook.mjs              set / info / delete Telegram webhook (reads .dev.vars or env)
├─ src/
│  ├─ index.ts                     Worker fetch + scheduled entry, /health, /telegram/webhook
│  ├─ env.ts                       Env bindings, config resolution, limits, /health status
│  ├─ core/                        Budget, D1 wrapper, crypto, redaction, text, diff, HTTP/SSRF, tar, zip
│  ├─ db/                          Row types, repository helpers, bootstrap seeding
│  ├─ agent/                       Profiles, skill context, resumable engine, cron sweeper
│  ├─ providers/                   OpenAI, Anthropic, Responses adapters (text + images) + retry/registry
│  ├─ tools/                       Canonical names, schema, 40 tool definitions (incl. skills + MCP), registry
│  ├─ workspace/                   D1 project/file/change service
│  ├─ memory/                      Long-term memory save/search/rank/context
│  ├─ skills/                      SKILL.md parser, D1 manager, GitHub/URL/upload/agent creation, built-ins
│  ├─ mcp/                         Streamable HTTP client + encrypted D1 server registry (tool cache)
│  ├─ media/                       Text/Office extraction, D1 media store, incoming media helpers
│  ├─ services/github.ts           GitHub REST client (public + optional PAT)
│  ├─ execution/adapter.ts         Capability/adapter registry (honest availability)
│  └─ telegram/                    API client, i18n (EN/FA), keyboards, commands, flows, callbacks, webhook
├─ tests/                          Vitest suites + in-memory D1 shim + fake Telegram/provider servers
├─ docs/                           Deployment, Telegram, providers, skills, testing, architecture
├─ wrangler.toml                   Workers Free + D1 + 1-minute cron, optional vars
├─ .dev.vars.example               Local development template
└─ package.json                    Scripts: dev, deploy, db:migrate:*, webhook:*, check, test
```

---

## Testing

```bash
npm run check        # TypeScript typecheck + all Vitest suites
npm run test         # tests only
npm run deploy:dry   # bundle verification without deploying
```

The test suite runs fully offline: an in-memory SQLite-backed D1 shim (`tests/helpers/d1.ts`), a fake Telegram Bot API server, and a scripted fetch router that rejects any unexpected URL. No real credentials, network calls or Cloudflare account are needed. See [`docs/TESTING.md`](docs/TESTING.md). Latest run: **9 test files, 140 tests passing** (including skills creation/upload/URL, MCP client/wizard, media extraction/store, vision parts across providers, oversized-media rejection and `/files`).

---

## Documentation

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — Cloudflare account, D1 creation/migrations, secrets, deployment, webhook registration, local dev, free-tier budgets, troubleshooting.
- [`docs/TELEGRAM.md`](docs/TELEGRAM.md) — commands, buttons, wizards, approvals, cancel/skip, languages, owner controls, admin tasks.
- [`docs/PROVIDERS.md`](docs/PROVIDERS.md) — provider setup walkthrough, protocol differences, custom headers, model resolution, rotation, testing, error handling.
- [`docs/SKILLS.md`](docs/SKILLS.md) — `SKILL.md` format, GitHub/URL/upload installs, `/skill new` wizard, agent-created skills, activation and tool restrictions, built-ins, updates/removal.
- [`docs/TESTING.md`](docs/TESTING.md) — test architecture, running tests, writing new tests, coverage map, debugging tips.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — request/engine lifecycle, budgets, resumable runs, schemas, security model, execution adapters and why no shell/Python.

---

## فارسی (خلاصه)

**BAGUETTE** یک ایجنت هوش مصنوعی تلگرامیِ الهام‌گرفته از OpenCode است که کاملاً روی سرویس‌های رایگان Cloudflare (Workers Free + D1 Free) اجرا می‌شود؛ بدون کارت بانکی، بدون احراز هویت پرداختی و بدون R2 یا سرویس پولی. یک ربات تلگرام خصوصی می‌سازید، سرویس‌دهندهٔ هوش مصنوعی خودتان (سازگار با OpenAI، Anthropic یا Responses) را از داخل تلگرام تنظیم می‌کنید و صاحب یک دستیار چندمرحله‌ای با ابزارهای واقعی می‌شوید: پروژه‌های ذخیره‌شده در D1 با ویرایش، پچ، دیف و تاریخچهٔ تغییرات؛ خواندن و ایمپورت مخازن عمومی گیت‌هاب (و نوشتن با توکن و دکمهٔ تأیید)؛ جست‌وجو و مطالعهٔ وب؛ ابزارهای قطعی ریاضی/JSON/متن و بررسی نحوی جاوااسکریپت؛ حافظهٔ بلندمدت؛ نشست‌های جداگانه؛ مهارت‌های سبک OpenCode با فایل‌های `SKILL.md` (نصب از گیت‌هاب، نشانی مستقیم HTTPS، بارگذاری فایل، ساخت مرحله‌به‌مرحله با ‎/skill new‎، ثبت دستی، و ساخت یا به‌روزرسانی توسط خود ایجنت)؛ سرورهای MCP روی Streamable HTTP (افزودن با ‎/mcp add‎، هدرهای رمزنگاری‌شده، ابزارهای ‎mcp_list‎/‎mcp_refresh‎/‎mcp_call‎)؛ و مدیریت کامل فایل‌ها در تلگرام: استخراج متن از فایل‌های متنی و Word/Excel/PowerPoint و واردکردن به پروژه، ارسال تصویر به مدل‌های بینایی، و ذخیره و ارسال دوبارهٔ ویدیو/صدا/PDF با ‎/files‎ (سقف هر فایل ۱٫۲ مگابایت در D1). رابط ربات دو زبانه (انگلیسی/فارسی) است و فقط حساب‌های مجاز فهرست‌شده در `TELEGRAM_OWNER_ID` (یک یا چند شناسهٔ عددی با کاما) اجازهٔ استفاده دارند؛ حساب‌های مجاز داده‌ها و تنظیمات مشترک دارند اما زبان، نشست/پروژه/ایجنت فعال و جریان ورودی هر کدام برای خودش جداست.

نکتهٔ مهم: Workers Free شل، پایتون یا npm ندارد؛ BAGUETTE کد را می‌نویسد، ویرایش و بررسی نحوی می‌کند اما هرگز ادعا نمی‌کند آن را اجرا کرده است. تحلیل صدا/ویدیو/PDF هم در Workers Free ممکن نیست؛ این فایل‌ها فقط ذخیره و دوباره ارسال می‌شوند. برای راه‌اندازی، کافی است مراحل [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) را دنبال کنید: ساخت دیتابیس D1، اجرای مایگریشن‌ها (از جمله `0002_skills_media_mcp.sql`)، ثبت چهار مقدار محرمانه، استقرار Worker و ثبت وبهوک تلگرام.
