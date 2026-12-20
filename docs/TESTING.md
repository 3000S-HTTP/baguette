# Testing guide

BAGUETTE ships with a fully offline test suite: **Vitest** + an in-memory SQLite-backed D1 shim + a fake Telegram Bot API server + a scripted `fetch` router that rejects unexpected URLs. No Cloudflare account, no bot token, no network access and no real AI provider are needed.

At the time of writing the suite has **8 test files and 124 tests** and runs in roughly 30–35 seconds on a laptop (live narration spaces Telegram messages ~300 ms apart, which adds wall-clock time to engine tests).

---

## 1. Running tests

```bash
npm run check        # tsc --noEmit + vitest run (the pre-deploy gate)
npm run test         # vitest run
npm run test:watch   # watch mode
npm run typecheck    # tsc --noEmit only
npm run deploy:dry   # wrangler deploy --dry-run (bundle verification)
```

Run one file or one test:

```bash
npx vitest run tests/telegram.test.ts
npx vitest run tests/engine.test.ts -t "approvals"
```

Requirements:

- Node.js **22.5+** (the D1 shim uses `node:sqlite`).
- No global installs; everything comes from `npm install`.

> **Windows/PowerShell tip:** Vitest writes progress/error logs to stderr. Piping output through PowerShell cmdlets can make the shell report `Exit code: 1` even when the summary says all files passed. Redirect to a file (`npx vitest run > out.log 2>&1`) or rely on the `Test Files` / `Tests` summary lines.

---

## 2. Test layout

```
tests/
├─ helpers/
│  ├─ d1.ts        SqliteD1Database + createTestDb() (in-memory D1 shim on node:sqlite)
│  └─ harness.ts   createHarness, installFetch, FakeTelegram, fixtures, OpenAI response builders
├─ core.test.ts        Budget, SecretBox (AES-GCM), redaction, URL safety, diff/patch, tar.gz, text helpers
├─ providers.test.ts   OpenAI / Anthropic / Responses adapters, retries, headers validation, model listing
├─ workspace.test.ts   Project & file lifecycle, validation, search, diffs, changes, limits
├─ memory.test.ts      Memory save/search/rank/scope/delete/clear
├─ skills.test.ts      SKILL.md parser, sanitization, install spec, built-ins/manual/GitHub in D1, updates
├─ features.test.ts    Skill creation/upload/URL installs + wizard, MCP client/wizard, media extraction/store, vision parts, `/files`
├─ tools.test.ts       Tool registry, schema validation, data tools, workspace/memory/skill/MCP/web tools
├─ engine.test.ts      Agent loop, limits/loops/retries, budgets/resume/cancel, approvals, delivery, sweeper
└─ telegram.test.ts    Worker entry, webhook auth, processUpdate flows, wizards, callbacks, approvals, API transport
```

`vitest.config.ts` runs in the `node` environment with a 20 s timeout per test, sequential file order and `restoreMocks: true`. The current suite is **9 files / 140 tests**.

---

## 3. The in-memory D1 shim (`tests/helpers/d1.ts`)

`SqliteD1Database` implements the subset of the Cloudflare D1 API used by the Worker (`prepare`, `bind`, `first`, `all`, `run`, `batch`, `exec`) on top of Node's built-in `node:sqlite` (`DatabaseSync`). `createTestDb()` creates a fresh `:memory:` database and applies **every** `migrations/*.sql` file in filename order (currently `0001_initial.sql` and `0002_skills_media_mcp.sql`) statement by statement, so **the real schema is what tests run against**.

Details worth knowing:

- `run()` returns `{ success, meta: { changes, last_row_id, ... } }`; bigint `lastInsertRowid` values from `node:sqlite` are normalized to numbers.
- `batch()` executes statements in a transaction and returns per-statement results.
- Bound values are passed through as-is; booleans should be converted to `0/1` by callers (as the real repo does).
- The shim does not emulate D1 network latency or the 50-subrequest limit; the `Budget` class is what enforces subrequest accounting in tests.

---

## 4. The harness (`tests/helpers/harness.ts`)

### `createHarness(envOverrides?, { budget? })`

Builds a complete, bootstrapped environment:

- fresh migrated D1 shim,
- `resolveConfig` with test values (`TEST_OWNER_ID = '555001'`, a fake bot token, webhook secret, base64 master key, `BAGUETTE_MAX_STEPS=8`, `BAGUETTE_SLICE_MS=20000`, `BAGUETTE_SUBREQUEST_BUDGET=42`),
- `SecretBox`, a `Budget`, a `Db` wrapper,
- `ensureBootstrap` so settings, six agents and eight built-in skills exist.

Returned `Harness`: `{ d1, env, cfg, box, budget, db, settings, ownerId }`.

> `resetBootstrapCache()` is called inside `createHarness`, because `ensureBootstrap` caches seeded owners per isolate.

### `installFetch(routes)`

Replaces `globalThis.fetch` with a `vi.fn()` that records every call (`FetchCall { url, method, headers, body, rawBody, json() }`) and dispatches to the first route returning a `Response`. **If no route matches, it throws** — this guarantees tests never hit the real network and catches accidental endpoint changes. Responses are built with `jsonResponse(data, status?)` and `textResponse(text, status?, contentType?)`.

For provider tests, helpers `openAiText('hello')` and `openAiToolCalls([{ id, name, arguments }], text?)` build realistic OpenAI chat completion payloads.

### `FakeTelegram`

A fake Bot API server. Because `TelegramApi` calls `cfg.telegramApiBase` (overridden to `https://telegram.test` in tests), every Telegram call is served locally.

- `tg.calls` — all recorded requests `{ method, params }` (`RecordedTgCall`).
- `tg.methods(method)` — filter by method name (`sendMessage`, `editMessageText`, `answerCallbackQuery`, `deleteMessage`, `sendDocument`, …).
- `tg.lastText()` — text of the last `sendMessage` (edits are not included).
- `tg.allTexts()` — texts of all sends and edits.
- `tg.route` — a `FetchRoute` property (a `(call) => Response | undefined | Promise<...>` function) that `installFetch` delegates Telegram URLs to; tests can wrap or replace it to script dynamic Telegram replies.
- `tg.override` — a hook property `(method, params) => Response | null`. Return a custom `Response` to override the default OK reply after the call was recorded (used to simulate delivery failures or network errors); return `null` to fall back.

Message id behavior:

- `sendMessage` / `sendDocument` assign `message_id` starting at **1000** in the **response**; the recorded request `params` never contain `message_id`.
- Edits reference the id returned by the earlier send. In tests use the `messageIdOf(tg, call)` helper (in `tests/telegram.test.ts`) to reconstruct the id of the n-th send: `1000 + index`.
- `editMessageText`/`deleteMessage` calls with a non-existent message id would fail on real Telegram; the fake records them regardless, so assert on ids explicitly when it matters.

### Telegram update builders

- `telegramUpdate(updateId, text, { userId?, chatId?, languageCode? })` — a private text message update from the owner by default.
- `callbackUpdate(updateId, data, messageId = 500, { userId?, chatId? })` — a callback query with `id = 'cbq-' + updateId` and `data` (e.g. `'qa:status'`, `'apr:abc'`).

In `telegram.test.ts`, `createBot(h)` provides `bot.text(text)`, `bot.callback(data, messageId?)` and `bot.raw(update)`; update ids increment from 1 and callbacks get `cbq-<updateId>`.

### Other fixtures

- `makeTgCtx(h, { language?, budget? })` — a `TgCtx` wired exactly like the webhook does (fresh `Db` and `TelegramApi` sharing the given budget).
- `addTestProvider(h, { name?, protocol?, baseUrl?, apiKey?, model?, headers?, isDefault?, temperature?, maxTokens? })` — creates a provider row with encrypted key/headers and returns its id (uses `TEST_PROVIDER_BASE` and `TEST_API_KEY` by default); `insertProviderRow(h, id, name, encryptedKey)` inserts a raw row when a fixed id is needed.
- `startTestRun(h, text, { providerId?, modelId?, agentId?, language?, maxSteps?, ... })` — creates (or reuses) a session plus a run and user message through `createRunWithUserMessage`, returning `RunFixture { run, session, agent, providerId }`.
- `makeToolContext(h, fx, extra?, budget?)` — a `ToolContext` for invoking tool handlers directly with real workspace/memory/skill services.

### Environment overrides

`makeEnv` sets the test-only base URLs so no real hosts are contacted:

- `TELEGRAM_API_BASE` → `https://telegram.test`
- tests set `GITHUB_API_BASE`, `GITHUB_RAW_BASE`, `GITHUB_CODELOAD_BASE` per suite for GitHub scenarios (skill install, repo tools)
- provider calls use `TEST_PROVIDER_BASE = 'https://ai.test/v1'`

These overrides are resolved in `src/env.ts` and are never needed in production.

---

## 5. Conventions and gotchas

- **Budgets:** every `Db`/`TelegramApi`/fetch call charges a `Budget`. Construct a fresh `Budget(42)` per operation in tests; for exhaustion tests use a tiny budget (for example `new Budget(4, 4)` with hard limit 4) and assert that nothing was sent. `BudgetExceededError` takes a single `kind` argument.
- **Timers:** `callProvider` retries sleep `600 ms` then `1400 ms` with real timers. `BAGUETTE_SLICE_MS` in the harness determines whether the engine grants the provider an internal retry (`maxRetries = 1` only when `remainingSoft() >= 7 && remaining > 15000`). Account for extra provider calls when scripting responses.
- **Live narration and final delivery:** every run sends separate narration messages (`sendMessage`): `🚀 Task accepted`, one `🧠 Step N/M …` per model call, `💬 …`/`🧠 Next actions …` when the model requests tools, `🛠 Running <tool>` + arguments and `✅/❌ <tool>` + result preview per tool, retry/pause/resume notes, and finally `✍️ Step N — writing the final answer…`. That last placeholder is then edited (`editMessageText`) into the final answer, so `tg.lastText()` is the placeholder/step message rather than the answer unless the placeholder could not be sent. Tests should assert narration content via `tg.methods('sendMessage')` and the answer via the last `editMessageText` (or `tg.allTexts()`). Each narration message costs a subrequest, so runs with many tool calls may legitimately `yield` within a 42-unit budget; tests that expect completion after a long scripted tool loop should loop slices until the run completes.
- **Engine slices:** `runSlice({ env, cfg, budget, box, mode })` is deterministic apart from `Date.now()` lease math; pass `nowMs` when testing lease expiry. The cron sweeper (`runSweep(env)`) creates its own budget and processes up to 3 due runs.
- **Secrets:** tests assert that provider keys never appear in Telegram calls, logs or errors, that `deleteMessage` is called for secret messages, and that stored ciphertext does not contain the plaintext.
- **Telegram message shape:** `callbackUpdate(...)` builds `message.chat` as `{ id, type: 'private' }`. When hand-building a callback update in a test, `message.chat` may be just `{ id }` — the code's `TelegramCallbackQuery` type only requires `{ id: number | string }` there (the group/private filter applies to messages, not callback `message.chat`).
- **HTML:** Telegram messages are HTML; escape values with `htmlEscape`/`escapeHtml`. Tests compare against `t(lang, key, params)` from `src/telegram/i18n.ts` where possible instead of hard-coding translated strings.
- **Persian literals:** keep test/source files UTF-8. Do not rewrite them with PowerShell 5.1 `Get-Content`/`Set-Content` (it reads as ANSI and corrupts Persian text); use a UTF-8-aware editor.

---

## 6. Coverage map

| Area | Suite(s) | What is verified |
| --- | --- | --- |
| Budget, crypto, redaction, URL guards, diff/patch, tar | `core.test.ts` | soft/hard budget semantics, AES-GCM round-trip/tamper/AAD, secret redaction patterns, SSRF/private-host blocking, unified diff & patch application, gzip tar caps, text helpers |
| Providers | `providers.test.ts` | OpenAI/Anthropic/Responses request shaping and response parsing, tool calls, retries on 429/5xx and no-retry on 4xx, budget charged per attempt, error redaction, custom header validation, `/models` listing |
| Workspace | `workspace.test.ts` | project name/path validation, create/list/open/delete, file write/read/edit/patch/delete, search (`instr`), diff vs snapshot, change history, size/count limits |
| Memory | `memory.test.ts` | save/dedupe, scope filtering, ranking, search, context assembly, forget/clear |
| Skills | `skills.test.ts` | frontmatter parsing errors, tool/trigger normalization, install spec parsing, built-in seeding, manual install/override, GitHub install via fake API, update by ref/commit, reset, removal |
| Skills/MCP/media/vision | `features.test.ts` | text + DOCX/XLSX/PPTX extraction without libraries, D1 media store list/delete, incoming media/skill-upload detection and UTF-8 caps, image parts for OpenAI/Anthropic/Responses, stored-image loading by message, agent skill creation + built-in protection, HTTPS `SKILL.md` install/update, `/skill new` wizard and `/skill upload`, MCP URL/header validation + wizard + client JSON/SSE, `/mcp` commands, `/files` list/send/info/delete, oversized-media rejection before `getFile`, voice-note acknowledgement |
| Tools | `tools.test.ts` | registry completeness vs `TOOL_NAMES`, schema validation, `calc`/`json_*`/`regex_tool`/`text_codec`/`js_check`/`diff_text`, workspace/memory/skill/MCP tools, web tools with SSRF guards, budget errors |
| Engine | `engine.test.ts` | end-to-end text and tool-call runs, multi-step loops, max steps, loop protection, tool errors, retryable provider failure → requeue → success/failure, budget yield and cron resume, lease contention, crash recovery, cancellation, approvals (approve/deny/expire), chunked delivery/idempotency, sweeper pruning |
| Telegram | `telegram.test.ts` | `/health` (including `owners` count and feature markers), webhook secret/400/405, owner allowlist (including the private "not allowed" notice with the sender's numeric id, a second allowlisted account sharing data with its own chat state and per-chat pending flow) + dedupe + language guess, every command/menu, plain-text run with progress edit, busy guard, no-provider error, `/new` + `/cancel` + pending expiry, provider wizard + secret deletion/encryption, `/apikey` + `/baseurl` + skip, callbacks/language/close, confirm dialogs, skill flags, manual + GitHub skill install, approval approve/deny end-to-end, `sendDocument` multipart + error redaction |

---

## 7. Writing new tests

1. Pick the closest existing suite. For Telegram flows, copy the `createBot`/`setupBot` pattern from `telegram.test.ts`; for engine behavior use `createHarness` + `installFetch` + `startTestRun` + `runSlice`.
2. Route every URL you expect. `installFetch` throws on unmatched URLs, so a missing route is an immediate, clear failure.
3. Script provider responses in order (`openAiToolCalls(...)`, then `openAiText(...)`) and keep `s.providerCalls` assertions focused on what matters (e.g. tool result text).
4. Assert side effects in D1 through repo helpers (`getRun`, `getApproval`, `getFileRow`, `getSettings`, `listMessages`) rather than raw JSON where possible.
5. Assert user-visible outcomes through `tg.methods(...)` and `t(lang, key)` strings.
6. Keep each test self-contained: fresh harness, fresh `Budget`, no shared mutable module state (bootstrap cache is reset by `createHarness`).
7. Run `npm run check` before considering the work done; then `npm run deploy:dry` if source changed.

### Debugging a failing test

- Re-run with `--reporter=verbose` and inspect the first assertion diff; most failures are test expectations around message ids, i18n text or the number of provider calls.
- Dump recorded Telegram calls with `console.log(tg.calls)` or filter with `tg.methods('editMessageText')`.
- Check `s.providerCalls.map(c => c.json())` to see exactly what was sent to the model, including the injected system prompt, active skills and tool results.
- If a provider retry is suspected, check whether `BAGUETTE_SLICE_MS` in the test allowed an internal retry (see conventions above).