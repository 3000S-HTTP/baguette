# Deployment guide

BAGUETTE runs on **Cloudflare Workers Free + D1 Free** with **no payment method, no credit card and no KYC**. You need:

- A free Cloudflare account (email sign-up only).
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- Your numeric Telegram user id (for example from [@userinfobot](https://t.me/userinfobot)).
- An AI provider endpoint and API key of your choice (BAGUETTE itself does not sell or bundle AI access).

> **Why no R2 / Durable Objects / Queues / Sandboxes?** R2 requires a payment method, and the other products are either paid, unnecessary, or outside the zero-cost policy. Everything BAGUETTE needs fits into Workers Free + one D1 database + one Cron Trigger.

---

## 1. Prerequisites

- Node.js **22.5 or newer** (the tests use `node:sqlite`).
- `npm` (installed with Node).
- A terminal in the `baguette/` project directory.

```bash
npm install
npx wrangler --version      # wrangler is installed as a dev dependency
npx wrangler login          # opens a browser and authorises your free account
```

`wrangler login` uses OAuth; it does not ask for a card or billing profile.

---

## 2. Create the D1 database

```bash
npx wrangler d1 create baguette
```

Wrangler prints a snippet like:

```toml
[[d1_databases]]
binding = "DB"
database_name = "baguette"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

Copy the generated **`database_id`** into `wrangler.toml`, replacing the placeholder `00000000-0000-0000-0000-000000000000`. Keep `binding = "DB"`, `database_name = "baguette"` and `migrations_dir = "migrations"` unchanged.

Then apply the schema (it is additive and safe to run more than once):

```bash
npm run db:migrate:remote
```

This runs all numbered migrations in order: `migrations/0001_initial.sql` plus `migrations/0002_skills_media_mcp.sql`. Together they create all tables and indexes:

`meta`, `settings`, `secrets`, `providers`, `models`, `agents`, `sessions`, `messages`, `runs`, `approvals`, `projects`, `project_files`, `project_changes`, `memories`, `skills`, `processed_updates`, `media_files`, `message_attachments`, `mcp_servers`.

> **Do not edit an applied migration after deploying.** Add new numbered files (for example `migrations/0003_something.sql`) and run `npm run db:migrate:remote` again. Wrangler tracks applied migrations in the `d1_migrations` table. `0002` is additive and safe on an existing deployment.

---

## 3. Generate and set secrets

Generate the two random secrets:

```bash
npm run secrets:generate
```

It prints:

- `MASTER_ENCRYPTION_KEY` — base64-encoded 32 random bytes (AES-256-GCM) that encrypts provider API keys and the GitHub token at rest.
- `TELEGRAM_WEBHOOK_SECRET` — URL-safe random token registered with Telegram; every webhook call is verified against it in constant time.

Set the four Worker secrets (each command prompts for the value without echoing it):

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put TELEGRAM_OWNER_ID
npx wrangler secret put MASTER_ENCRYPTION_KEY
```

| Secret | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather, e.g. `123456789:AA...` |
| `TELEGRAM_WEBHOOK_SECRET` | Output of `npm run secrets:generate` |
| `TELEGRAM_OWNER_ID` | Your numeric Telegram user id, or several ids separated by ASCII commas for additional trusted accounts (e.g. `123456789,987654321`; numeric digits only, no quotes, no `@username`; the first id is the shared data tenant) |
| `MASTER_ENCRYPTION_KEY` | Output of `npm run secrets:generate` |

Notes:

- **Keep `MASTER_ENCRYPTION_KEY` safe.** If you change or lose it, existing encrypted provider keys and the GitHub token become unreadable; re-enter them with `/apikey` or `/settings`.
- `TELEGRAM_OWNER_ID` is an identifier, not a password. You may put it in `[vars]` in `wrangler.toml` instead of a secret if you prefer, but keeping it as a secret is also fine.
- **Multiple accounts:** every id in `TELEGRAM_OWNER_ID` can use the bot and they all share one workspace (providers/keys, agents, skills, sessions, projects, memory, GitHub token). Each account keeps its own UI language, active session/project/agent pointers and pending wizard flow, and replies always go to the chat that started the run. See [`TELEGRAM.md`](TELEGRAM.md#multiple-allowlisted-accounts). Only add accounts you fully trust with the workspace and your provider usage.
- Secrets set with `wrangler secret put` are visible in the Cloudflare dashboard only as names; they are never printed by BAGUETTE and are redacted from logs and errors.

### Optional tuning (`[vars]` in `wrangler.toml`)

All optional variables are plain text in `wrangler.toml` with safe defaults. You can edit them before deploying.

| Var | Default | Allowed range | Effect |
| --- | --- | --- | --- |
| `BAGUETTE_MAX_STEPS` | `12` | 1–40 | Maximum model calls per run (tool steps). When reached the agent produces a final summary or reports `max steps`. |
| `BAGUETTE_SLICE_MS` | `20000` | 2000–90000 | Soft time budget of one engine slice. Webhook-triggered slices are additionally capped at 22 s so they finish inside `waitUntil`. |
| `BAGUETTE_SUBREQUEST_BUDGET` | `42` | 16–48 | Soft count of subrequests (fetch + D1; a D1 `batch()` counts as one). Out-of-range values are clamped. |
| `BAGUETTE_MAX_HISTORY` | `40` | 6–120 | Number of recent messages loaded into the model context. |
| `ALLOW_INSECURE_PROVIDER_URL` | `false` | `true`/`false` | **Local development only.** Allows `http://` loopback provider Base URLs (`localhost`, `127.0.0.1`, `[::1]`). Leave unset in production. |

The four test-only endpoint overrides (`TELEGRAM_API_BASE`, `GITHUB_API_BASE`, `GITHUB_RAW_BASE`, `GITHUB_CODELOAD_BASE`) exist for the offline test harness. Do not set them in production.

---

## 4. Deploy the Worker

```bash
npm run deploy
```

Wrangler uploads the bundle and prints the URL, usually:

```
https://baguette.<your-subdomain>.workers.dev
```

The `wrangler.toml` also registers the cron trigger:

```toml
[triggers]
crons = ["* * * * *"]
```

Every minute Cloudflare invokes the Worker's `scheduled` handler with a completely fresh 50-subrequest budget. It resumes paused runs, delivers unfinished final answers, expires stale approvals and prunes old processed updates.

Optional pre-flight check without deploying:

```bash
npm run deploy:dry
```

---

## 5. Register the Telegram webhook

The helper script reads `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` from the environment or from `.dev.vars` (environment wins), never prints the token, and calls `setWebhook` with `secret_token` and `allowed_updates: ["message", "callback_query"]`.

```bash
npm run webhook:set -- https://baguette.<your-subdomain>.workers.dev/telegram/webhook
```

Useful variants:

```bash
npm run webhook:info          # getWebhookInfo (URL, pending updates, last error)
npm run webhook:delete        # remove the webhook
```

Or call the script directly:

```bash
node scripts/set-webhook.mjs set <url> [--drop]
node scripts/set-webhook.mjs info
node scripts/set-webhook.mjs delete [--drop]
```

`--drop` calls `deleteWebhook` with `drop_pending_updates: true` first. Secrets must be available in the shell environment (e.g. PowerShell `$env:TELEGRAM_BOT_TOKEN = '...'`) or in `.dev.vars`.

---

## 6. Verify

1. **Health endpoint:**

   ```bash
   curl https://baguette.<your-subdomain>.workers.dev/health
   ```

   It returns `200` with `{"ok":true,...,"features":["multi-owner","live-narration","skills-create","mcp","media","vision"],"owners":1,...,"config":{"TELEGRAM_BOT_TOKEN":true,...,"DB":true},"missing":[],...}` when everything is present. `owners` is the number of valid numeric ids parsed from `TELEGRAM_OWNER_ID` (use `2` for two accounts) and `features` confirms which build is deployed. It reports only whether each **name** is present — never values. If anything is missing it returns `503` and lists the names in `missing`.

   Missing configuration on the webhook path returns `503` as well; BAGUETTE never echoes secret values in errors.

2. **Telegram:** open a private chat with your bot from an allowlisted account and send `/start`.
   - Accounts not listed in `TELEGRAM_OWNER_ID` and group chats are ignored silently (the webhook still returns `200`).
   - On first contact each account's UI language is guessed from Telegram's `language_code` (Persian if it starts with `fa`/`pes`/`per`), and can be switched in `/settings`.

3. **Connect a provider:** `/provider add` and follow the wizard, then `/model` to pick a model, then send a normal message.

---

## 7. Local development

```bash
cp .dev.vars.example .dev.vars
# edit .dev.vars with your four values; use a test bot token
npm run db:migrate:local
npm run dev                     # wrangler dev on http://localhost:8787
```

- **Telegram webhook while developing:** Telegram must reach your Worker over HTTPS. Either deploy to `workers.dev` and point the webhook there, or use a tunnel to localhost. During local tests you can also call `POST http://localhost:8787/telegram/webhook` yourself with the `X-Telegram-Bot-Api-Secret-Token` header.
- **Test cron ticks locally:** `npm run dev -- --test-scheduled`, then open `http://localhost:8787/__scheduled?cron=*+*+*+*+*` (or `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"`).
- **Local provider:** `ALLOW_INSECURE_PROVIDER_URL=true` in `.dev.vars` lets you add `http://127.0.0.1:<port>/v1` as a provider while the Worker runs locally. Workers deployed to Cloudflare cannot reach your machine over loopback.
- `.dev.vars` is gitignored. Never commit it.

---

## 8. Free-tier limits and how BAGUETTE stays inside them

| Limit | Free plan | BAGUETTE design |
| --- | --- | --- |
| Worker requests | 100,000 / day | One webhook per update + one cron tick per minute (~1,440/day) |
| CPU time | **10 ms per invocation** | Bounded algorithms only: bounded diffs, regex/calc guards, tar caps, 60 KB static-analysis cap, size limits on fetch and parse |
| Subrequests | **50 per invocation** (fetch + D1; D1 `batch()` = 1) | Soft budget 42 with a 4-subrequest reserve for clean persistence and lease release; engine yields before running out and the cron resumes with a fresh budget |
| `waitUntil` | ~30 s after response | Webhook returns `200` immediately; the slice runs with a soft deadline of `min(BAGUETTE_SLICE_MS, 22 s)` |
| Memory | 128 MB | 200 KB per file, 64 KB per skill file, 1.2 MB per media file, truncated tool outputs (28 KB persisted), capped web responses |
| Cron Triggers | 5 per account, min 1 min | A single `* * * * *` trigger |
| D1 reads/writes | 5M rows read/day, 100k rows written/day | Batched writes, indexed lookups, single-row settings/meta access, history windowed by `BAGUETTE_MAX_HISTORY` |
| D1 storage | 5 GB total, 500 MB / database, 2 MB / row | Text workspace: 20 projects, 400 files and ~4 MB per project. Media store: ≤ 250 files and ≤ 1.2 MB per file (base64 rows stay under 2 MB); each row stays well under 2 MB |
| D1 SQL | 100 KB SQL length; `LIKE` pattern ≤ 50 bytes | Search uses `instr(lower(...), lower(?))` instead of `LIKE` |

A single task can span multiple invocations: the webhook starts the first slice, and the next cron ticks continue it until the final answer is delivered. That is how a 12-step tool-using task works on a runtime that allows only 10 ms CPU and 50 subrequests per invocation.

---

## 9. Operating and updating

- **Update the code:** edit, run `npm run check` (typecheck + tests), then `npm run deploy`. Secrets and D1 data are untouched.
- **Update the schema:** add `migrations/000N_*.sql`, run `npm run db:migrate:remote` **before** deploying code that needs it. This feature pack uses `0002_skills_media_mcp.sql` (`media_files`, `message_attachments`, `mcp_servers`).
- **Rotate a provider API key:** `/apikey <provider>` in Telegram; your message containing the key is deleted immediately after saving.
- **Change the Base URL:** `/baseurl <provider>`.
- **Change the BotFather token:** `npx wrangler secret put TELEGRAM_BOT_TOKEN`, then `npm run webhook:set -- <url>` again.
- **Rotate `TELEGRAM_WEBHOOK_SECRET`:** generate a new value, `npx wrangler secret put TELEGRAM_WEBHOOK_SECRET`, then re-run `npm run webhook:set -- <url>` so Telegram sends the new secret.
- **Rotate `MASTER_ENCRYPTION_KEY`:** set the new key, then re-enter every provider key via `/apikey` and the GitHub token via `/settings` (old ciphertexts become unreadable).
- **Add or remove a Telegram account:** update `TELEGRAM_OWNER_ID` (comma-separated ids; `npx wrangler secret put TELEGRAM_OWNER_ID`, or edit `[vars]` and `npm run deploy`). A new account is recognised on its first `/start` with no migration; removing an id blocks it immediately, its per-chat state row stays in D1.
- **Backups:** `npx wrangler d1 export baguette --remote --output backup.sql` (contains encrypted secrets only; the ciphertext is useless without `MASTER_ENCRYPTION_KEY`).
- **Logs:** `npx wrangler tail` streams Worker logs. Logs contain event names, ids and redacted error text — never tokens, API keys or message bodies.

---

## 10. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/health` returns `503` | A secret or the D1 binding is missing (or `TELEGRAM_OWNER_ID` has no valid numeric id) | Check `missing` in the response; set the listed names with `wrangler secret put` and redeploy |
| Second Telegram account gets no reply | Worker still runs old single-owner code, or `TELEGRAM_OWNER_ID` does not contain that account's numeric id (only one id parsed) | Open `/health`: `features` must include `multi-owner` and `owners` must be `2`. Send `/start` privately from the second account: the bot replies with the exact numeric ID to add. Set `TELEGRAM_OWNER_ID` to `existingId,newId` (numeric ids, ASCII comma, no quotes, existing id first), then check `/health` again |
| Telegram says the webhook failed, or updates never arrive | Webhook not registered, wrong URL, or secret mismatch | `npm run webhook:info`; re-run `npm run webhook:set -- <url>` after setting the same `TELEGRAM_WEBHOOK_SECRET` as the Worker |
| Webhook returns `403` | `X-Telegram-Bot-Api-Secret-Token` does not match `TELEGRAM_WEBHOOK_SECRET` | Re-register the webhook with the deployed secret |
| Webhook returns `400` | Body is not JSON or has no numeric `update_id` | Only Telegram (or a correct test request) should call it |
| Bot replies “no provider configured” | No provider or no model selected | `/provider add`, then `/model` |
| Bot replies 401/403 provider error | Wrong API key | `/apikey <provider>` (the error message also points to `/apikey`) |
| Provider Base URL rejected | Not `https://`, has credentials/query/fragment, or `http://` non-loopback | Use the exact HTTPS base URL from your provider's docs, e.g. `https://api.example.com/v1` |
| A provider error message appears after retries | Provider outage, rate limit, invalid model or timeout | Try again later, check `/provider test <name>`, `/model`, `/status` |
| A task shows `⏸ Pausing…` and has not continued yet | Engine yielded to stay inside the free request budget; cron will resume | Wait for the next minute's cron tick (`▶️ Resuming…` should appear); check `/status`. If it stays queued, confirm the cron trigger exists in the dashboard |
| Model returns unsupported tool calls or empty replies | Some models (especially small/chat-only models) do not support tool calling | Pick a tool-capable model via `/model` |
| “Budget” message or callback alert | That invocation ran out of its 50-subrequest budget | Send the command again; agent runs resume automatically via cron |
| Persian text looks garbled in local shell tools | PowerShell 5.1 reads files as ANSI | Open files with a UTF-8-aware editor; the bot itself returns proper UTF-8 |
| Sending a file says it is too large | Telegram reported a size above `MAX_MEDIA_BYTES` (1,200,000 bytes ≈ 1.14 MB), or `getFile` did | Compress/split the file; Workers Free + D1 cannot store larger media without R2 (deliberately excluded) |
| `/skill install https://…` fails | URL is not HTTPS/public, returns a non-text content type, exceeds 120 KB, or the host is private/localhost | Use a raw `SKILL.md` on a public HTTPS host; check the exact error text. GitHub repo/tree URLs belong to the GitHub installer |
| `/mcp add` rejects the URL or refresh fails | Not HTTPS/public, unsupported headers, timeout, or the server does not speak Streamable HTTP 2025-06-18 | Use the server's Streamable HTTP endpoint (not SSE-only/stdio), remove managed headers, and try `/mcp refresh <id>`; some servers require an `Authorization` header |
| Photo is acknowledged but the model did not “see” it | The selected model/provider does not support image input, or the image exceeded 1.2 MB | Pick a vision-capable model (`/model`); images are sent as protocol-native image parts only for JPEG/PNG/GIF/WebP |

---

## 11. Privacy and cost checklist

- Only Telegram accounts listed in `TELEGRAM_OWNER_ID` (one or more ids) can use the bot; everything else is dropped before touching D1. Listed accounts share one workspace and are all fully trusted; each keeps its own chat state (language, active pointers, pending flow).
- Messages, files, sessions, memories, skills and stored media are kept only in **your** D1 database.
- Provider API keys, the GitHub token and MCP auth headers are stored **AES-256-GCM encrypted** in D1, and are only decrypted in memory for outbound calls.
- Cloudflare Workers Free + D1 Free + Cron Triggers are free of charge and do not require a credit card. BAGUETTE makes outbound requests only to Telegram, your configured AI provider, GitHub (when you use GitHub features), configured MCP servers (when the agent calls them), HTTPS `SKILL.md` URLs you install, and the web sites you ask it to fetch/search.
