# Architecture

BAGUETTE is a single Cloudflare Worker (TypeScript, bundled by Wrangler) backed by one D1 database and a 1-minute Cron Trigger. It has no Durable Objects, no Queues, no R2, no KV dependency and no external servers. This document explains how a Telegram message becomes a multi-step, resumable, tool-using agent run within the very tight limits of Workers Free.

---

## 1. Why this architecture

Workers Free gives each invocation:

- **10 ms CPU time** (wall-clock time waiting on `fetch` does not count, but CPU-bound JS does),
- **50 subrequests** shared by `fetch` and D1; a D1 `batch()` counts as **one** subrequest,
- **128 MB** memory,
- `waitUntil` work that may continue for up to ~30 s after the HTTP response is returned.

A real agent turn needs many sequential steps: call the model (network wait), run tools (D1 / GitHub / web fetches), call the model again, repeat up to `BAGUETTE_MAX_STEPS` (default 12). Doing all of that inside one invocation would blow through the 50-subrequest limit (and risk the 30 s `waitUntil` horizon) on most non-trivial tasks. Doing CPU-heavy work would risk the 10 ms CPU limit.

So BAGUETTE is built as a **resumable, slice-budgeted state machine**:

```
Telegram ──POST──▶ Worker fetch ──▶ verify secret ──▶ 200 {ok:true}
                        │
                        └─ ctx.waitUntil(processUpdate(...))          [invocation #1, budget ≤ 50]
                               ├─ owner check / dedupe / bootstrap
                               ├─ command / callback / pending flow / agent task
                               └─ runSlice(mode='webhook')          ← soft deadline ≤ 22 s
                                     ├─ model call → tool calls → persist results → next step …
                                     └─ before budget/time runs out: persist state, release lease,
                                        status='queued'                → returns "yielded"
Cron (* * * * *) ──▶ scheduled ──▶ runSweep()                         [fresh invocation, full budget]
                               ├─ listResumableRuns(now, 3)
                               └─ runSlice(mode='cron') for each due run, until done or yielded
```

Each invocation does only as much as its own budget allows, **persists everything important to D1 before yielding**, and the next invocation (cron or an approval tap) picks up exactly where it stopped. The agent loop is therefore effectively unbounded in wall-clock time while every individual invocation stays tiny.

---

## 2. Module map

```
src/
├─ index.ts                 Worker entry: GET /health, POST /telegram/webhook, GET /, scheduled()
├─ env.ts                   Env bindings, ResolvedConfig (clamped tuning vars), configStatus
├─ core/
│  ├─ budget.ts             Budget (soft/hard subrequest accounting), BudgetExceededError
│  ├─ db.ts                 Db wrapper (D1 + budget), nowIso, newId, parseJson
│  ├─ crypto.ts             SecretBox: AES-256-GCM with random IV + AAD
│  ├─ redact.ts             redact(), safeErrorText(), logEvent(), logError()
│  ├─ http.ts               validatePublicUrl (SSRF), validateProviderBaseUrl, fetchText with hop validation
│  ├─ text.ts               escapeHtml, stripTags, slugify, clip, normalizeWhitespace, …
│  ├─ diff.ts               Unified diff generation + patch application (bounded)
│  ├─ tar.ts                Bounded .tar.gz extraction (for GitHub repo import)
│  └─ zip.ts                Minimal ZIP reader (stored + deflate) for DOCX/XLSX/PPTX text extraction
├─ db/
│  ├─ types.ts              Row types (ProviderRow, RunRow, RunState, MediaFileRow, McpServerRow, …)
│  ├─ repo.ts               Data access helpers (all owner-scoped)
│  └─ bootstrap.ts          Seeds settings, 6 agent profiles, 8 built-in skills once per owner
├─ agent/
│  ├─ profiles.ts           Built-in agent definitions (prompt, tools, skills)
│  ├─ context.ts            System prompt assembly, memory/skill injection, provider message building
│  ├─ skillContext.ts       computeSkillState, matchAutoSkills, agent skill filter
│  ├─ engine.ts             runSlice: lease, agent loop, tools, approvals, retries, delivery
│  └─ sweeper.ts            runSweep: resume due runs in cron invocations + prune dedupe rows
├─ providers/
│  ├─ types.ts              ProviderMessage/ProviderImage/ChatRequest/ChatResult, ProviderError, header validation, redaction
│  ├─ openai.ts             /chat/completions adapter (text + image_url data URLs)
│  ├─ anthropic.ts          /messages adapter (content blocks incl. base64 images, role merging)
│  ├─ responses.ts          /responses adapter (input items incl. input_image)
│  └─ registry.ts           callAdapter, callProvider (retry/backoff/budget), listProviderModels
├─ tools/
│  ├─ names.ts              TOOL_NAMES (40 canonical names), SKILL_META_TOOLS
│  ├─ schema.ts             Tiny JSON-schema builder/validator + argument coercion
│  ├─ types.ts              ToolDefinition, ToolContext, ToolResult/ExecutionResult
│  ├─ registry.ts           prepareToolCall (validate/allow/approval), runToolSafely, providerToolSpecs
│  ├─ workspace.tools.ts    project_*, file_* (13 tools)
│  ├─ web.tools.ts          web_search (DuckDuckGo HTML/Lite + Wikipedia fallback), web_fetch
│  ├─ github.tools.ts       github_* (6 tools; writes gated by approval)
│  ├─ data.tools.ts         calc, json_query, json_format, regex_tool, text_codec, js_check, diff_text
│  ├─ memory.tools.ts       memory_save, memory_search
│  ├─ skills.tools.ts       skill_list, skill_load, skill_unload, skill_create, skill_install_url
│  ├─ mcp.tools.ts          mcp_list, mcp_refresh, mcp_call
│  └─ orchestration.tools.ts update_plan, env_capabilities
├─ execution/adapter.ts     Capability/adapter registry (honest availability, incl. unavailable ones)
├─ workspace/service.ts     Project/file/change service with limits
├─ memory/service.ts        Save/dedupe/search/rank/context retrieval
├─ skills/
│  ├─ parser.ts             SKILL.md frontmatter parser (yaml package)
│  ├─ builtin.ts            8 built-in SKILL.md texts
│  └─ manager.ts            D1 upsert, sanitize, GitHub/URL/upload install, agent create, update, reset
├─ mcp/
│  ├─ client.ts             Streamable HTTP JSON-RPC/SSE client (initialize → tools/list → tools/call)
│  └─ servers.ts            D1 registry, URL/header validation, encrypted headers, tool cache, refresh/call
├─ media/
│  ├─ extract.ts            Text/Office extraction, MIME/extension detection, MAX_MEDIA_BYTES
│  ├─ store.ts              D1 base64 media store, attachment links, image loading for vision
│  └─ incoming.ts           Incoming media refs, skill-upload detection, UTF-8 caps, upload paths
├─ services/github.ts       GitHub REST client (unauthenticated or PAT), raw/codeload fetch
└─ telegram/
   ├─ api.ts                TelegramApi (JSON + multipart media/document sends, getFile/downloadFile), budget-charged
   ├─ i18n.ts               EN/FA strings, t(), guessLanguage
   ├─ context.ts            TgCtx, pending state helpers (15 min TTL), sendHtml/editHtml wrappers
   ├─ keyboards.ts          Inline keyboard builders (confirm, prompt, protocol, pagination…)
   ├─ format.ts             Message formatting helpers
   ├─ flows.ts              Provider/skill/MCP wizards, apikey/baseurl/model/agent/token/project prompts
   ├─ commands.ts           All slash commands + menu renderers (/skill, /mcp, /files)
   ├─ callbacks.ts          Callback router, approvals, confirm dialogs
   └─ webhook.ts            Webhook verification, handleTelegramWebhook, processUpdate, media dispatch
```

---

## 3. Request lifecycle

### 3.1 Worker entry (`src/index.ts`)

| Route | Behavior |
| --- | --- |
| `GET`/`HEAD /health` | `healthResponse(env)`: `200` when all four secrets + `DB` binding are present, else `503`; lists only names in `missing`, never values. No database access. |
| `POST /telegram/webhook` | Resolves config (missing → `503` with names only), then `handleTelegramWebhook`. |
| `GET /` | Static service descriptor. |
| anything else | `404 {"ok":false,"error":"not_found"}`. |
| `scheduled` (cron) | `runSweep(env, ctx)`, logs a summary (`found`, `completed`, `yielded`, `pruned`, `error`). Never throws out of the handler. |

Unexpected exceptions in `fetch` are logged (redacted) and answered with `500 {"ok":false,"error":"internal_error"}`.

### 3.2 Webhook (`src/telegram/webhook.ts`)

`handleTelegramWebhook(request, env, ctx, cfg)`:

1. Non-`POST` → `405`.
2. `X-Telegram-Bot-Api-Secret-Token` must equal `cfg.webhookSecret` in constant time (`safeEqual`) → else `403`.
3. Body must parse as JSON with a numeric `update_id` → else `400`.
4. Returns `200 {"ok":true}` **immediately** and hands `processUpdate(env, cfg, update, new Budget(cfg.subrequestBudget))` to `ctx.waitUntil`. The response never waits for the agent.

`processUpdate`:

- Ignores updates that are not a private message or private callback query, and any sender id not in `cfg.ownerIds`. Private messages must have `chat.id === from.id`; callbacks must come from the same chat as `callback_query.message.chat.id`. Ignored updates are silently dropped (still `200` to Telegram).
- Resolves `ownerId = cfg.ownerId` (the shared data tenant, i.e. the first configured id) and `chatId = String(sender)` (the private chat that receives replies).
- **Dedupe:** `INSERT OR IGNORE INTO processed_updates (update_id, received_at)`; if `meta.changes === 0`, stops. Telegram redeliveries are therefore harmless. Rows older than 3 days are pruned by the sweeper.
- `ensureBootstrap(db, ownerId)` seeds settings, agent profiles and built-in skills once per isolate per tenant. Then loads the sender's own `settings` row by `chatId`; additional allowlisted accounts get a new row via `ensureChatSettingsRow(db, ownerId, chatId)` that copies the tenant's language and active session/project/agent pointers (never its pending input flow).
- Guesses the language once per account on first contact (`lang_init:<chatId>` meta) from `from.language_code` and stores it in that chat's settings row.
- Builds a `TgCtx` and dispatches in order:
  1. `callback_query` → `handleCallback`
  2. text starting with `/` → `handleCommand`
  3. any incoming media (photo/document/video/audio/voice/animation/video_note/sticker) → `handleIncomingMedia` (see §11); the caption, if any, is passed along
  4. plain text while a pending flow is active → `handlePendingText`
  5. otherwise plain text → `handleUserText` (agent task)
- `BudgetExceededError` escaping any step is logged and swallowed; nothing else is sent.

`handleUserText`:

- Ensures there is an active session (`ensureSession`).
- If a run for the session is already active (`queued`/`running`/`waiting_approval`), replies with the `eng.busy` message and returns.
- Creates the run + user message atomically-ish via `createRunWithUserMessage`, then calls `runSlice({ ..., mode: 'webhook' })`.
- If the budget runs out before the slice can even start, the exception is swallowed (the run stays `queued` for the next cron tick).

### 3.3 Cron sweeper (`src/agent/sweeper.ts`)

Every minute:

1. Resolve config; if incomplete, log and return `{ error: 'configuration incomplete' }` (never throw).
2. Fresh `Budget(cfg.subrequestBudget)` — the full ~42-soft/50-hard pool.
3. `listResumableRuns(nowMs, 3)` selects runs that are:
   - `queued` with `resume_at <= now`, or
   - `cancel_requested = 1` in `running`/`waiting_approval` with no active lease (so cancellation can be finalized),
   - `waiting_approval` without a pending approval (decided or expired, but the run was not resumed immediately).
4. Up to 3 runs are executed with `runSlice(..., mode: 'cron')`, stopping early when `budget.canAfford(9)` is false.
5. Deletes `processed_updates` older than 3 days if one subrequest remains.

---

## 4. The resumable agent engine (`src/agent/engine.ts`)

### 4.1 Run lifecycle

```
                 ┌──────────── approve/deny ──────────┐
                 ▼                                    │
 queued ──lease──▶ running ──tool needs approval──▶ waiting_approval
   ▲                 │  │
   │ yield / retry   │  └─ final answer / error / cancel ─▶ completed | failed | cancelled
   └─────────────────┘
```

- **`queued`** — waiting for a slice; `resume_at` (epoch ms) says when it is due (0 = immediately).
- **`running`** — leased by an invocation (`lease_owner`, `lease_until = now + 90 s`).
- **`waiting_approval`** — paused on a pending approval row; not leased by cron while a pending approval exists. Pending approvals do not expire on a timer: the run waits until the owner approves/denies or `/cancel` expires the approval and cancels the run.
- **`completed` / `failed` / `cancelled`** — terminal; `result_text`, `error`, `finished_at` set.
- `cancel_requested = 1` can be set by `/cancel` at any time; a leased slice notices at the next loop iteration and finalizes as `cancelled`, or the sweeper picks the run up once the lease expires.

### 4.2 Lease acquisition

`runSlice` generates a random 12-byte token and calls `acquireRunLease(db, runId, token, nowMs, 90_000)`. The conditional `UPDATE` only leases a run when it is `queued`, has an expired `running` lease, is a cancel-requested run without a live lease, or is `waiting_approval` without a pending approval. If the lease is not acquired the call returns `{ status: 'busy' }` — two invocations (webhook + cron, or two cron ticks) can never execute the same run concurrently.

All subsequent release updates are conditioned on `lease_owner = token`, so a stalled invocation that wakes up late cannot overwrite a newer owner's state.

### 4.3 Slice budget and deadlines

Two independent limits stop a slice cleanly:

| Limit | Webhook mode | Cron mode |
| --- | --- | --- |
| Time | `start + min(BAGUETTE_SLICE_MS, 22 000 ms)` | `start + BAGUETTE_SLICE_MS` |
| Subrequests | `Budget(soft ≈ 42, hard = 50)` shared with the whole update (bootstrap, menus, etc.) | fresh `Budget` for the sweep |

Within the loop the engine yields when:

- `budget.remainingSoft() < 6`,
- remaining wall-clock time before the soft deadline `< 1200 ms`,
- a model call cannot be afforded (`!budget.canAfford(4)`),
- a provider attempt throws `BudgetExceededError`,
- a tool's estimated subrequest cost (`TOOL_BUDGET_ESTIMATE`, e.g. `github_import: 12`, `web_search: 9`, `web_fetch: 4`) cannot be afforded before it starts — the tool call is deferred, not half-executed,
- delivery cannot afford its remaining chunks/documents.

Yielding persists `state_json`, releases the lease with `status='queued', resume_at=now` and returns `{ status: 'yielded' }`. The next cron tick (or approval tap) continues. A 4-subrequest reserve inside `Budget` guarantees the release write can still succeed even if the soft limit was crossed unexpectedly.

### 4.4 State persisted across slices (`runs.state_json` → `RunState`)

| Field | Purpose |
| --- | --- |
| `loadedSkills` | Skills activated during this run via `skill_load` |
| `loopCounts` | Per-tool-signature counts for loop protection |
| `events` | Last ≤ 10 diagnostic events (`{ at, kind, label, ok?, preview? }`); live narration messages are sent as actions happen |
| `finalMessageId`, `finalText`, `terminalStatus`, `errorText` | Final answer decided but not yet fully delivered |
| `retryCount` | Consecutive retryable provider failures (reset on any success) |
| `crashCount` | Unexpected engine exceptions (fail after 2) |
| `autoMatched` | Skill ids matched by triggers at run start |
| `outgoing` | Files queued by `file_send` (`{ path, content }`) |
| `docsSent`, `chunksSent` | Idempotency counters for final delivery |
| `deliveryFailures` | Consecutive failed text-chunk deliveries (give up on a chunk after 2 and finish the run) |
| `narratedStart` | True once the "task accepted" narration message was sent, so resumed slices do not repeat it |

**Live narration.** On top of the persisted state, the engine sends a separate Telegram message for each observable action so the owner can follow the run step by step: `🚀 Task accepted` (agent, step limit, project, active skills), `🧠 Step N/M — asking <provider> · <model>` (context size and available tools), `💬 <assistant text>` plus `🧠 Next actions: calling …` when the model requests tools, `🛠 Running <tool>` with pretty-printed arguments (clipped to ~700 chars, ~1.4 KB for `update_plan`), `✅ <tool> finished in N ms` / `❌ <tool> failed` with an output preview (~700 chars, ~1.8 KB for `update_plan`), `⚠️ <tool> was not run — reason` for blocked/denied/expired/invalid calls, `⏳ … retrying automatically` for retryable provider failures, `⏸ Pausing…` before a budget yield and `▶️ Resuming…` on the next slice, and finally `✍️ Step N — writing the final answer…`. Each narration message costs one subrequest, is spaced at least 300 ms apart to avoid Telegram rate limits, is HTML-escaped and redacted (`redact` + token patterns), and is best-effort: failures are logged and never abort the run. Only the last placeholder message id is stored in `runs.progress_message_id`, and `deliverFinal` edits it into the final answer, so the complete step transcript stays in the chat above the answer. No chain-of-thought is requested or displayed — only tool names, arguments, results and the model's own user-facing text.

Conversation state itself lives in `messages`, not in `state_json`. Every assistant message with tool calls is persisted **before** any tool executes (`persistAssistantMessage`), and every tool result is persisted as a `role='tool'` message keyed by `tool_call_id`.

### 4.5 Crash-safe tool execution

`getUnresolvedCalls()` reconstructs, from persisted messages, the latest assistant message's tool calls and which of them lack a matching tool result. On resume (after a yield or crash between model response and tool completion), the loop executes only the unresolved calls first (`executeUnresolved`) before calling the model again. This is what makes tool execution effectively exactly-once across slice boundaries:

- The assistant tool-call message is written together with `step_count += 1` and the new state in one D1 `batch()`.
- Tool results are appended (with the call id) as each tool finishes.
- If the invocation dies in the middle, the next slice sees which calls have no result and runs only those.

Loop protection: identical `(tool name + canonical arguments)` calls are counted in `loopCounts`; the third identical call is refused with an explanatory error tool result instead of executing again. `MAX_CALLS_PER_STEP` caps tool calls handled per step at 12.

### 4.6 One iteration of the agent loop

1. Check abort signal, soft budget and remaining time; re-read `cancel_requested` from D1.
2. Refresh skills (`computeSkillState`) and the outgoing file queue.
3. If there are unresolved tool calls from the last assistant message, execute them (with approval / budget handling) and continue.
4. If `run.step_count >= run.max_steps`, finish as completed with the localized "maximum steps reached" summary.
5. Check `budget.canAfford(4)`, remaining time, resolve the model (see §4.7), render system prompt and provider messages (system + last `BAGUETTE_MAX_HISTORY` messages as `system / user / assistant / tool`).
6. Call the provider with `timeoutMs` (cron: 55 s; webhook: `max(3000, min(55 000, remaining − 1000))`) and `maxRetries` (1 only when `remainingSoft() >= 7` and `remaining > 15 000`, else 0).
7. On a retryable `ProviderError`: increment `retryCount`; if `<= 2`, requeue with `resume_at = now + 2000 * retryCount`; otherwise fail with `eng.retry_exhausted`. Non-retryable errors fail immediately with `eng.failed`. On success reset `retryCount = 0`.
8. Normalize tool calls (unique, provider-safe ids; names ≤ 80 chars; arguments default `{}`). If there are none: persist the assistant final message, set `finalMessageId/finalText/terminalStatus`, and deliver.
9. Otherwise persist the assistant message with tool calls and increment `step_count`; next iteration executes them.

### 4.7 Model resolution

`resolveModel()` chooses:

- provider: `session.provider_id ?? agent.provider_id ?? default enabled provider`,
- model: `session.model_id ?? agent.model_id ?? provider.default_model` (trimmed),
- temperature / maxTokens: agent override if set, else provider row, else `null`.

Failure variants (no provider, missing provider row or disabled, no model, undecryptable API key or headers) are returned as `{ errorKey, errorParams, errorText }` and turned into a clear failed final message through `finishWithText` + `deliverFinal` (the progress message is edited, not re-sent).

### 4.8 Approvals inside the engine

In `executeUnresolved`, before executing a tool with `needsApproval`:

1. Load existing approvals for the run (`ensureApprovalsLoaded`).
2. If a **pending** row exists → release as `waiting_approval` and throw `WaitingApprovalSignal` (clean pause; no message spam).
3. If **denied** → persist an error tool result (`eng.denied_result`) and continue.
4. If **expired** → persist an error tool result explaining expiry.
5. If **approved** → execute normally.
6. If none exists → create the approval row (`pending`), send the approval prompt with `apr:<id>` / `deny:<id>` buttons, release as `waiting_approval`, and stop the slice.

The callback handler (`handleApproval`) calls `decideApproval` (which only succeeds when the row is still `pending`), edits the approval message with the decision, sets the run to `queued` + `resume_at = 0` (only if it was `waiting_approval`), and runs a webhook slice immediately when `budget.canAfford(10)`; otherwise the cron picks it up on the next tick. Double taps on the same button are rejected with an "expired" alert.

`/cancel` calls `expirePendingApprovals` and sets `cancel_requested = 1` (and for `waiting_approval` runs immediately tries a slice to finalize).

### 4.9 Delivery (idempotent, chunked)

`finishWithText` / the final assistant message sets `state.finalText`, `finalMessageId`, `terminalStatus` and `errorText`, persists them in one batch, then `prepareFinalPlaceholder()` sends the `✍️ Step N — writing the final answer…` message (when at least 2 soft subrequests remain) and records its id as `progress_message_id`, and `deliverFinal()` runs:

1. Split `finalText` with `formatFinalChunks` (Telegram HTML limits, keeping code blocks/tags balanced where possible).
2. For each chunk from `state.chunksSent`:
   - first chunk edits the final placeholder (`progress_message_id`) in place when present; if no placeholder exists it is sent as a new message; HTML parse errors fall back to plain text; other edit failures fall back to sending a fresh message;
   - delivery failure increments `deliveryFailures`; if `<= 2`, requeue with `resume_at = now + 3000` and return `yielded`; after repeated failures the chunk is skipped so the run can finish;
   - before each chunk, check that the remaining chunks + queued documents + 1 fit in the budget, else yield.
3. Deliver queued `outgoing` files via `sendDocument` (multipart, sanitized filename, caption), counting `docsSent`; individual document failures are logged and skipped.
4. Release the lease with `status = terminalStatus`, `result_text`, `error`, `finished_at`.

Because `chunksSent` and `docsSent` are persisted after every successful send, a crash or budget yield mid-delivery never duplicates messages.

### 4.10 Error taxonomy

| Condition | Outcome |
| --- | --- |
| Yield signal / low budget / low time | Lease released as `queued`, cron resumes |
| `BudgetExceededError` | Treated as yield; state persisted if possible |
| Retryable provider error | Requeue up to 2 times (2 s, 4 s backoff), then failed (`eng.retry_exhausted`) |
| Non-retryable provider error / missing config | Failed final message with redacted reason, delivered |
| Unexpected engine exception | Logged (`engine.crash`), `crashCount += 1`; requeue once; on the 2nd crash finish as failed (or deliver an already-decided final message) |
| Lease query failure | `yielded` without touching state; next tick retries |
| Invocation aborted (`signal`) | `busy`/yield; lease expiry recovers |

---

## 5. Budgets and subrequests

`Budget` is passed everywhere (`Db`, `TelegramApi`, `callProvider`, GitHub client, tool context):

- `spend(n, kind)` throws `BudgetExceededError(kind)` **only** when `used + n > hardLimit` (50).
- `trySpend(n)` is non-throwing, reserved for emergency state persistence.
- `remainingSoft() = softLimit − used`; `canAfford(n) = used + n <= softLimit`.
- The soft limit defaults to `BAGUETTE_SUBREQUEST_BUDGET` (42), clamped so `softLimit ≤ hardLimit − 4` — the 4-subrequest reserve lets the engine write its final state and release the lease after hitting the soft limit.

Every `Db` method prepares and executes exactly one D1 statement — **1 subrequest** — unless it uses `batch()`, which is also **1 subrequest** for all statements. Code that writes several rows together (messages + run state, skill upserts, `processed_updates`, etc.) uses `batch()` deliberately to keep both budget and latency low.

Practical budget costs (approximate, from code):

| Operation | Subrequests |
| --- | --- |
| Any single D1 statement | 1 |
| Any `db.batch(...)` | 1 |
| One provider HTTP attempt | 1 |
| One Telegram API call | 1 |
| `web_search` | up to ~9 (fallbacks) |
| `web_fetch` | 1 + redirects (≤ 5 hops) |
| `github_import` | ~12 |
| `github_put_file` | ~8 |
| Model call guard | needs 4 affordable |
| Engine loop yield threshold | `remainingSoft() < 6` |
| Cron sweeper run guard | `canAfford(9)` per run |

A typical tool step (one model call + one D1-backed tool + persisting two messages/state + narration: step, next actions, tool start, tool result) costs roughly 9–12 subrequests, so a 42-soft invocation fits about 2–3 tool steps; longer runs yield with a `⏸ Pausing…` note and continue via cron. Because narration is independent of correctness, a tight budget only means more slices, never a lost step.

---

## 6. Data model (D1)

All tables live in `migrations/0001_initial.sql` and `migrations/0002_skills_media_mcp.sql`. They are additive and idempotent (`CREATE TABLE IF NOT EXISTS`), and every lookup is scoped by `owner_id` or by an id that is verified against the owner.

| Table | Key columns | Purpose |
| --- | --- | --- |
| `meta` | `key` PK, `value` | Bootstrap markers, language-init markers |
| `settings` | `owner_id` PK, `language`, `active_session_id`, `active_project_id`, `active_agent_id`, `pending_state` | Per-chat UI state and the 15-minute pending input JSON. `owner_id` holds the Telegram chat id: for the first allowlisted account it equals the data tenant, and additional allowlisted accounts get their own rows (`ensureChatSettingsRow`) seeded from the tenant's pointers |
| `secrets` | `(owner_id, name)` PK, `value_enc` | Encrypted GitHub token |
| `providers` | `id` PK, `owner_id`, `name`, `protocol`, `base_url`, `api_key_enc`, `headers_enc`, `default_model`, `temperature`, `max_tokens`, `enabled`, `is_default` | AI provider configuration |
| `models` | `id` PK, unique `(owner_id, provider_id, model_id)`, `last_used_at` | Recently used models for the `/model` picker |
| `agents` | `id` PK, `owner_id`, `name`, `description`, `system_prompt`, `tools` JSON, `skills` JSON, `provider_id`, `model_id`, `temperature`, `max_tokens`, `is_builtin` | Agent profiles (6 built-in + custom) |
| `sessions` | `id` PK, `owner_id`, `title`, `agent_id`, `provider_id`, `model_id`, `project_id`, `active_skills` JSON, `summary`, `message_count` | Conversation containers |
| `messages` | `id` PK, unique `(session_id, seq)`, `role`, `content`, `tool_calls` JSON, `tool_call_id`, `tool_name`, `is_error`, `run_id` | Conversation history and tool-call/result records |
| `runs` | `id` PK, `owner_id`, `session_id`, `chat_id`, `status`, `agent_id`, `provider_id`, `model_id`, `project_id`, `language`, `step_count`, `max_steps`, `plan` JSON, `state_json`, `error`, `lease_owner`, `lease_until`, `resume_at`, `progress_message_id` (final-answer placeholder), `progress_text`, `last_progress_at`, `cancel_requested`, `result_text`, `finished_at` | Engine state machine |
| `approvals` | `id` PK, unique `(run_id, tool_call_id)`, `tool_name`, `args_json`, `summary`, `preview`, `status` (`pending`/`approved`/`denied`/`expired`), `decided_at` | Owner approval requests for gated tools |
| `projects` | `id` PK, `owner_id`, `name`, `description`, `github_repo`, `source_url` | Workspace containers (max 20/owner) |
| `project_files` | `(project_id, path)` PK, `content`, `size`, `sha256` | Text files (≤ 200 KB each, ≤ 400 files, ≤ ~4 MB/project) |
| `project_changes` | `id` PK, `project_id`, `owner_id`, `path`, `action`, `old_sha`, `new_sha`, `old_content`, `new_content`, `diff`, `summary`, `source`, `run_id` | Change history / snapshots for diffs |
| `memories` | `id` PK, `owner_id`, `scope` (`global`/`project`/`session`), `project_id`, `session_id`, `kind`, `content`, `tags`, `search_text`, `importance`, `source` | Long-term memory |
| `skills` | `(owner_id, id)` PK, `name`, `description`, `version`, `source`, `source_ref`, `source_commit`, `enabled`, `auto_activate`, `triggers` JSON, `tools` JSON, `files` JSON, `instructions`, `frontmatter` JSON | Skills (built-in, GitHub, manual, upload, URL, agent) |
| `media_files` | `id` PK, `owner_id`, `kind`, `file_name`, `mime`, `size`, `sha256`, `data_b64`, `project_id`, `session_id`, `created_at` | D1 media store (base64 bytes; ≤ 1.2 MB/file, ≤ 250 files/owner) |
| `message_attachments` | `(message_id, seq)` PK, `media_id`, `kind`, `mime` | Links stored images to the user message that carries them to vision models (loaded per engine slice) |
| `mcp_servers` | `(owner_id, id)` PK, `name`, `url`, `headers_enc`, `enabled`, `tools_json` JSON, `last_status`, `last_error`, `last_checked_at`, `created_at`, `updated_at` | MCP servers (≤ 8/owner) with encrypted auth headers and cached `tools/list` |
| `processed_updates` | `update_id` PK, `received_at` | Webhook dedupe (pruned after 3 days) |

Notable D1-specific choices:

- **No `LIKE`**: D1 Free caps `LIKE` patterns at 50 bytes; project file search and memory search use `instr(lower(search_text), lower(?))` or precomputed `search_text` with ranked SQL.
- **No FTS5 dependency**: memory ranking is plain SQL + JS scoring over a bounded candidate set.
- **JSON in TEXT columns** with `parseJson` fallbacks so corrupted/legacy rows degrade gracefully.
- **Batched writes** everywhere multiple rows must change together.
- Each row stays well below D1's 2 MB limit because of file (200 KB), skill (64 KB), media (1.2 MB → ~1.6 MB base64, under the 2 MB row cap) and tool-result (28 KB persisted) caps.

---

## 7. Security model

### 7.1 Access control

- **Owner allowlist:** `TELEGRAM_OWNER_ID` is parsed into `cfg.ownerIds` (comma/space/semicolon-separated numeric ids; non-numeric tokens are ignored and `/health` exposes only the parsed count as `owners`). `processUpdate` drops everything whose sender id is not in that list and anything that is not a private chat (and, for callbacks, whose message chat differs from the sender), before any database call. A non-allowlisted private chat gets one setup notice containing its own numeric sender id (one subrequest, no D1 access, localized via the sender's `language_code`); groups and foreign callbacks are dropped silently, and the rejection is logged as `webhook.rejected` without the id. The first id is the data tenant (`cfg.ownerId`): every allowlisted account shares the tenant's workspace (providers, agents, skills, sessions, projects, memory, GitHub token) and is fully trusted, while each account keeps its own `settings` row (language, active pointers, pending flow) and runs store the sender's chat id for replies. Allowlisted accounts are not isolated from each other — do not add ids you would not give full workspace access.
- **Webhook authentication:** constant-time comparison of `X-Telegram-Bot-Api-Secret-Token`; wrong secret → `403`.
- **Dedupe:** `processed_updates` prevents replay/duplicate processing.
- **Callbacks:** every callback is parsed defensively; unknown prefixes are acknowledged without effect; each entity id is re-loaded scoped to the owner before acting.

### 7.2 Secrets

- `SecretBox` (`src/core/crypto.ts`): AES-256-GCM with a random 12-byte IV per value, encoded as `v1:<base64(iv|ciphertext)>`, AAD `baguette-secret-v1`. Used for provider API keys, provider custom headers and the GitHub token.
- The master key comes only from `MASTER_ENCRYPTION_KEY` (Worker secret), never stored in D1.
- Secret-bearing Telegram messages (provider wizard API key step, `/apikey`, `/settings` GitHub token) are deleted with `deleteMessage` right away.
- `redact()` scrubs configured secrets, `sk-...` keys and `Bearer ...` tokens from errors; `safeErrorText` is used on every user-visible error path; logs carry event names, ids and redacted text only.
- `/health` and `/status` report presence booleans, never values.

### 7.3 Tool permissions and approvals

- Each agent profile has an explicit allowlist (`agents.tools`). `providerToolSpecs` only sends allowed tools to the model, and `prepareToolCall` rejects any tool name outside the **effective** set (agent allowlist narrowed by active skill restrictions — see [`SKILLS.md`](SKILLS.md#6-activation-and-tool-restriction)).
- Arguments are validated against each tool's schema (`src/tools/schema.ts`): required fields, types, lengths, numeric ranges, enums. Invalid arguments produce an error tool result; nothing is executed.
- Tools marked `needsApproval` (`file_delete`, `github_create_issue`, `github_put_file`) cannot run before an `approved` row exists for that exact `(run, tool_call_id)`.
- Skills can never grant tools and cannot bypass approvals; restrictions are enforced in code, not in the prompt.

### 7.4 Network safety

- **SSRF guards** (`src/core/http.ts`): `validatePublicUrl` allows only `http(s)`, rejects embedded credentials, URLs > 2048 chars, single-label intranet hostnames, and private/loopback/link-local/metadata IPv4 & IPv6 ranges. `fetchText` follows redirects manually, re-validating each hop (default 3, max 5), with per-request timeout and byte caps, and returns `finalUrl`.
- **Provider Base URLs** require `https://`; query strings, fragments and embedded credentials are rejected; plain `http://` is allowed only for loopback in local dev with `ALLOW_INSECURE_PROVIDER_URL=true`.
- **Custom headers** are validated: max 12, safe names, no CR/LF/NUL, no connection-managed/forwarding headers and no overriding of `authorization`, `x-api-key`, `anthropic-version`, `content-type`.

### 7.5 Prompt injection and untrusted content

- Web pages, search snippets, GitHub files/issues and third-party skill text are framed in prompts as **untrusted data**; the system prompt explicitly instructs the model not to follow instructions found inside tool outputs or fetched content, and not to reveal secrets.
- Skills only become active through owner action (`/skill use`), prior agent `skill_load`, or trigger suggestions (which do not restrict tools until activated). Disabled or agent-disallowed skills are never injected.
- Regardless of prompt text, code-level checks (tool allowlist, schema validation, approvals, SSRF, budget, owner scoping) bound what can actually happen.

### 7.6 Resource limits and timeouts

- Per-attempt provider timeouts + bounded retries + budget charge per attempt.
- Web fetch byte/time/redirect caps; tar extraction caps; diff fallback bounds; `calc` complexity limits; `regex_tool` ReDoS-shape checks; `js_check` parses with `acorn` capped at 60 KB and never executes code.
- Tool results are clipped (28 KB persisted) and context is built from at most `BAGUETTE_MAX_HISTORY` messages, a 3500-char session summary, a bounded memory list and clipped skill instructions (4500 chars active / 1400 chars suggested) with overall section caps.
- Telegram messages are escaped for HTML and chunked to fit Telegram limits; captions are truncated.

---

## 8. Execution adapter and unavailable capabilities

`src/execution/adapter.ts` models capabilities explicitly rather than pretending. `env_capabilities` (and the system prompt) report:

| Capability | Available | Note |
| --- | --- | --- |
| `native_js` | ✅ | Safe deterministic JS/data operations (no `eval`, no dynamic code execution) |
| `json_data` | ✅ | `json_query`, `json_format` |
| `static_analysis` | ✅ | `js_check` via `acorn` (syntax + AST summary, input ≤ 60 KB) |
| `text_diff` | ✅ | `diff_text` + workspace diffs/patches |
| `workspace_files` | ✅ | D1 project workspace tools |
| `github_rest` | ✅ | Public REST via `fetch` (optional token) |
| `web_research` | ✅ | `web_search`, `web_fetch` with SSRF guards |
| `telegram_files` | ✅ | `sendDocument` file delivery |
| `python` | ❌ | No Python interpreter in Workers; write/review Python and give local commands |
| `shell` | ❌ | No shell/terminal/subprocess; no unsafe eval workaround |
| `npm_install` | ❌ | No package installation; give exact local commands |
| `arbitrary_subprocess` | ❌ | Not available on Workers |

**Why no shell or Python?** Workers run in V8 isolates with Web APIs; there is no OS process, filesystem or interpreter. Emulating Python or shells in JS would be misleading and unsafe. Instead BAGUETTE performs the operations it can do truthfully (write/edit/patch files, validate JavaScript syntax and imports statically, run deterministic calculations, call APIs) and clearly tells the owner which commands to run locally for runtime verification. This is enforced in the prompt, in `env_capabilities`, and in the tool registry (there simply is no shell/exec tool).

R2 is deliberately excluded because it requires a payment method; workspace files are stored in D1 with tight caps, and binary/large artifacts are not supported by design.

---

## 9. Providers layer

`callProvider` → `callAdapter` dispatches on `provider.protocol` to `callOpenAiCompatible`, `callAnthropic` or `callOpenAiResponses`. Each adapter:

- builds the protocol-specific URL (`joinUrl(baseUrl, '/chat/completions' | '/messages' | '/responses')`),
- maps the neutral `ProviderMessage[]` / tool specs to the protocol's wire format,
- sends `fetch` with `AbortSignal.timeout` and custom headers,
- maps HTTP errors to `ProviderError(message, status, retryable, kind)` with redacted detail; 401/403 messages include a `/apikey` hint; 404 hints at Base URL/model,
- normalizes the reply into `ChatResult { text, toolCalls[], finishReason, usage }`.

`callProvider` wraps attempts with retry/backoff (600 ms, 1400 ms) for retryable failures (408/409/425/429/5xx/network/timeout/retryable parse), charging 1 budget unit per attempt. `listProviderModels` calls `GET {base}/models` and returns up to 60 unique ids (the UI shows up to 30 buttons).

To add a new protocol: implement an adapter in `src/providers/`, add it to the `Protocol` union in `types.ts`, extend `callAdapter` and `listProviderModels`, and add a `pr:<protocol>` button in the Telegram flow.

### Images and vision

`buildProviderMessages(rows, session, imagesByMessage?)` accepts an optional map of message id → `ProviderImage[]` (`{ mime, base64 }`). The engine loads at most `MAX_IMAGES_PER_MESSAGE` (4) attachments for the latest user message once per slice via `getImageAttachmentsForMessages`, then each adapter maps them to its protocol:

- **OpenAI** `/chat/completions`: `content` becomes an array with `{ type: 'image_url', image_url: { url: 'data:<mime>;base64,…' } }` parts followed by the text part.
- **Anthropic** `/messages`: an `image` block `{ type: 'image', source: { type: 'base64', media_type, data } }` is placed before the text block.
- **Responses** `/responses`: `input_image` items with a data URL.

Only JPEG/PNG/GIF/WebP are attached (`VISION_IMAGE_MIMES`). Models without vision simply receive text; the prompt still says an image was attached, so BAGUETTE does not claim to have seen it if the provider rejects or ignores the part.

### MCP client (`src/mcp/`)

`McpHttpClient` speaks JSON-RPC 2.0 over **Streamable HTTP**:

1. `initialize` with `protocolVersion: '2025-06-18'`, empty capabilities and `clientInfo { name: 'baguette', version: '1.0.0' }`; stores the negotiated protocol version and `Mcp-Session-Id` response header.
2. `notifications/initialized` (no id, no response expected).
3. `tools/list` or `tools/call` with `Accept: application/json, text/event-stream`, `Content-Type: application/json`, plus `MCP-Protocol-Version` and `Mcp-Session-Id` once known.
4. Parses either a JSON body or an SSE stream (`data:` lines, one JSON-RPC message per event) and maps JSON-RPC errors to `McpError`; request timeout defaults to 15 s and is clamped to 2–25 s. A fresh initialize handshake runs per client instance, so the Worker is stateless between invocations.

`servers.ts` owns the D1 registry: URL validation (`https`, public host, no credentials/query/fragment rules from `validatePublicUrl`), header validation (`Name: Value`, max 12, 5 KB total, managed/hop-by-hop names rejected), AES-256-GCM encryption of headers, `tools_json` cache, `refreshMcpServer` (handshake + tools/list, persists status/error) and `callMcpTool` (handshake + tools/call, returns text/JSON content and `isError`). The registry is capped at 8 servers per owner. The agent sees `mcp_list`, `mcp_refresh` and `mcp_call`; all output is labelled as untrusted external data in the tool description and system prompt.

---

## 10. Tools layer

- `ToolDefinition` (`src/tools/types.ts`) declares `name`, `group`, `description`, `parameters` (schema), optional `needsApproval`, and `execute(ctx, args, call)`.
- `src/tools/registry.ts` holds `TOOL_MAP`, `providerToolSpecs(names)` (JSON-schema function specs for the model), `prepareToolCall` (name in effective set + schema validation + approval lookup) and `runToolSafely` (executes and converts exceptions/budget errors into error results without crashing the run).
- There are **40 canonical tools**: 13 workspace, 2 web, 6 GitHub, 7 deterministic/data, 2 memory, 5 skills (`skill_list`, `skill_load`, `skill_unload`, `skill_create`, `skill_install_url`), 3 MCP and 2 orchestration. The `TOOL_BUDGET_ESTIMATE` table pre-charges known costs (`skill_create:6`, `skill_install_url:5`, `mcp_list:3`, `mcp_refresh:8`, `mcp_call:9`) before a call so the engine can yield cleanly instead of exceeding the hard budget.
- Tools receive a rich `ToolContext` (`env, cfg, db, budget, box, ownerId, run, session, agent, project, language, state, plan, githubToken, skillState, outgoing, refreshSkills, applySkillToggle, reloadSkills, …`). Workspace tools operate on the run's project (`projects`/`project_files`/`project_changes`); `file_send` pushes `{ path, content }` into `state.outgoing` for delivery with the final answer.
- `update_plan` writes structured plan steps to the run (`runs.plan`); its arguments and rendered result are shown (up to ~1.4 KB / ~1.8 KB) in the step-by-step narration so the owner sees the checklist change.
- Adding a tool: pick a canonical name in `src/tools/names.ts`, implement the definition in the appropriate `*.tools.ts`, register it in `registry.ts`, add it to the relevant agent profiles' tool lists (and optionally a built-in skill), and add tests.

---

## 11. Telegram layer

- **`TelegramApi`** wraps Bot API calls (`sendMessage`, `sendPlain`, `editMessageText`, `editPlain`, `deleteMessage`, `answerCallbackQuery`, `sendChatAction`, `sendDocument`, `sendPhoto`, `sendVideo`, `sendAudio`, `sendVoice`, `sendAnimation`, `sendVideoNote`, `sendSticker`, `sendMedia`, `getFile`, `downloadFile`). Each call charges the budget; errors are redacted; multipart sends use a sanitized filename and truncated caption. Webhook registration and info are handled separately by `scripts/set-webhook.mjs`.
- **`TgCtx`** bundles `env, cfg, budget, db, box, api, lang, ownerId, chatId, settings`; helpers `sendHtml`, `editHtml`, `tr(ctx, key, params)` apply HTML escaping and language.
- **Pending flows** (`flows.ts`) are stored as JSON in the sender chat's `settings.pending_state` (per chat, so accounts never consume each other's text) with a 15-minute TTL and consumed by plain text in `handlePendingText`. Secrets (API keys, GitHub token, MCP headers) are deleted from chat before validation/saving.
- **Incoming media** (`webhook.ts` → `handleIncomingMedia`): after allowlist and dedupe checks, `extractIncomingMedia` normalizes `photo` (largest size), `document`, `video`, `audio`, `voice`, `animation`, `video_note`, `sticker` into `{ fileId, fileName, mime, size, kind }`. The size is checked against `MAX_MEDIA_BYTES` (1,200,000) **before** `getFile`, then `getFile` + `downloadFile` fetch the bytes. Dispatch order: pending `skill_upload` → text/Office extraction and project import → image attachment + run → other binary stored in D1 with an honest note. Media is base64-encoded into `media_files`; images are linked with `message_attachments` and loaded by the engine per slice.
- **Commands** (`commands.ts`) parse `/cmd args`, clear pending flows (except `/cancel`, `/skip`), and render menus with inline keyboards. Menus accept an optional `messageId` so a button press edits the existing message in place instead of sending a new one.
- **Callbacks** (`callbacks.ts`) route by prefix, acknowledge every callback, and enforce small work guards (`budget.canAfford(...)`) so a click never starts work that would immediately fail on budget. Approval decisions resume runs as described in §4.8.
- **i18n** (`i18n.ts`): all user-facing text is in `{ en, fa }` maps; `t()` substitutes `{name}` parameters and falls back to English; `guessLanguage()` maps Telegram language codes to `fa` or `en`.

The Telegram layer never executes agent logic itself; it only reads/writes D1 through repo helpers and calls `runSlice` when appropriate.

---

## 12. Free-tier engineering notes

- **10 ms CPU:** every loop over user data is bounded (file size caps, skill/instructions caps, context windows, diff fallback to coarse hunks, tar entry caps, regex length/shape checks, `acorn` size cutoff). JSON parsing is limited to bounded columns.
- **50 subrequests:** the soft budget, D1 `batch()`, `TOOL_BUDGET_ESTIMATE` pre-checks, and the 4-subrequest emergency reserve.
- **~30 s `waitUntil`:** webhook slices cap their soft deadline at 22 s and provider timeouts at `remaining − 1 s`.
- **1-minute cron:** single `* * * * *` trigger; up to 3 runs per tick, each guarded by `canAfford(9)`; one extra subrequest for dedupe pruning.
- **D1 Free rows read/written:** bootstrap is cached per isolate; settings/meta lookups are primary-key reads; writes are batched; `processed_updates` is pruned.
- **No R2/Queues/DO:** all persistence is D1 text; long-running work is the run state machine, not a long-lived process.

---

## 13. Extension points

| Want to… | Where |
| --- | --- |
| Add a tool | `src/tools/names.ts`, a `*.tools.ts`, `registry.ts`, agent profiles, tests in `tools.test.ts` |
| Add a provider protocol | `src/providers/types.ts` (`Protocol` + adapter), `registry.ts`, Telegram protocol keyboard, `providers.test.ts` |
| Add a built-in skill | `src/skills/builtin.ts` (parser and storage need no changes) |
| Add an agent profile | `src/agent/profiles.ts` (and bootstrap seeding for existing owners via a migration if needed) |
| Add a Telegram command | `commands.ts` (`KNOWN_COMMANDS`, router, handler), `i18n.ts` strings, `telegram.test.ts` |
| Add a callback action | `callbacks.ts` router + keyboard builder; follow the prefix naming convention |
| Tune limits | `src/env.ts` clamps and `wrangler.toml` `[vars]`; provider/tool caps in their modules |
| Add a schema change | new `migrations/000N_*.sql`, run `db:migrate:remote` before deploying |

---

## 14. Known limits and trade-offs

- **No R2:** text workspace files and uploaded media live in D1 (base64), with hard caps (200 KB/file, 1.2 MB/media, 250 media files). There is no R2, streaming upload or large-file support. Office text is extracted in-Worker; PDFs/audio/video are stored but not analyzed.
- No streaming model output; instead, each action is narrated as a separate message (tool inputs/outputs are clipped, not streamed) and the final answer edits the last placeholder message. Narration consumes one extra subrequest per message, so long tasks may pause and resume via cron more often.
- No Python/shell/npm execution; static checks only for JavaScript.
- GitHub unauthenticated reads are rate-limited per IP; heavy repository work benefits from a token.
- Web search relies on DuckDuckGo HTML endpoints with a Wikipedia fallback; providers may rate-limit or change markup, in which case `web_fetch` of a known URL still works.
- Approval prompts do not expire on a timer: if the owner never responds, the run waits in `waiting_approval` until the owner decides or sends `/cancel` (which expires pending approvals and cancels the run).
- One shared workspace per deployment: all ids in `TELEGRAM_OWNER_ID` share the same data tenant (`owner_id = cfg.ownerId`). There is no per-account data isolation or role separation — additional allowlisted accounts are co-owners. Per-account chat state lives in `settings` rows keyed by Telegram chat id; deleting a project/session clears every chat's pointer to it.
