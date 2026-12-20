# Providers guide

BAGUETTE is model- and vendor-agnostic. You add one or more **providers** from Telegram, each with its own Base URL, protocol, encrypted API key, optional custom headers, default model, temperature and max tokens. There is no built-in provider account, no reseller and no lock-in — any compatible endpoint works, including a gateway on your own machine during local development.

---

## 1. Supported protocols

| Protocol | Wizard label | HTTP endpoint | Auth header | Request shape | Response parsing |
| --- | --- | --- | --- | --- | --- |
| `openai` | OpenAI-compatible | `POST {base}/chat/completions` | `Authorization: Bearer <key>` | `messages` (text and `image_url` parts), `tools` (`function` tools), `tool_choice: "auto"` | `choices[0].message` (`content`, `tool_calls`), `usage` |
| `anthropic` | Anthropic-compatible | `POST {base}/messages` | `x-api-key: <key>` + `anthropic-version: 2023-06-01` | `system`, `messages` with content blocks (`text`, `image`), `tools` (`input_schema`), `max_tokens` required | `content[]` (`text`, `tool_use`), `stop_reason`, `usage` |
| `responses` | OpenAI Responses | `POST {base}/responses` | `Authorization: Bearer <key>` | `input[]` items (`message` with `input_text`/`input_image`, `function_call`, `function_call_output`), `tools` (function tools), `max_output_tokens` | `output[]` (`message`/`output_text`, `function_call`), `status`, `usage` |

All three run over plain HTTPS JSON (non-streaming). The Worker parses the full JSON response, executes tools locally, and sends the next request in a new HTTP call. There is no SSE streaming, so no long-lived connections are needed.

### Base URL rules

The Base URL is validated when you enter it (`validateProviderBaseUrl`):

- must be `https://` (or `http://` loopback only when `ALLOW_INSECURE_PROVIDER_URL=true` in local dev),
- 1–500 characters,
- no embedded username/password,
- no query string or fragment,
- trailing slashes are stripped before the endpoint path is appended.

The path after the base is fixed per protocol. Common examples:

| Service | Protocol | Base URL | Notes |
| --- | --- | --- | --- |
| OpenAI | `openai` | `https://api.openai.com/v1` | Model ids like `gpt-4.1-mini`, etc. Check current model docs |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | Model ids like `claude-sonnet-4-5`, etc. |
| OpenAI Responses | `responses` | `https://api.openai.com/v1` | The adapter appends `/responses` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | Provider routing happens on their side |
| Groq | `openai` | `https://api.groq.com/openai/v1` | OpenAI-compatible |
| Together / Fireworks / DeepInfra / vLLM / LM Studio / Ollama (OpenAI mode) | `openai` | the service's `/v1` base | Any OpenAI-compatible server |
| Local gateway during `wrangler dev` | any | `http://127.0.0.1:<port>/v1` | Only with `ALLOW_INSECURE_PROVIDER_URL=true`, and only reachable from the local Worker |

> Base URL examples are illustrative. Always copy the current base URL from your provider's documentation; BAGUETTE does not bundle a provider catalog, so nothing breaks when vendors rename models.

### Protocol specifics worth knowing

- **Anthropic:** BAGUETTE converts assistant tool calls into `tool_use` blocks and tool results into `tool_result` blocks inside user messages, and merges consecutive same-role turns because the Messages API requires alternating roles. `max_tokens` is mandatory there, so it falls back to `2048` when you did not set one. Temperature is clamped to `0..1`.
- **Responses:** assistant tool calls become `function_call` items, tool results become `function_call_output` items keyed by `call_id`. Reasoning/status fields are ignored except for incomplete/max-output reporting. `max_tokens` maps to `max_output_tokens`.
- **OpenAI-compatible:** tool calls use the classic `tools`/`tool_calls` format; `temperature` and `max_tokens` are only sent when configured, so the provider's own defaults apply otherwise.

The UI displays effective defaults of **temperature 0.4** and **2048 max tokens** when a provider leaves them blank; those are the values the display shows, while the request only contains explicitly configured values (except Anthropic's required `max_tokens`).

### Images (vision)

When you send a photo, BAGUETTE stores it in D1 and attaches it to the user message as a `ProviderImage` (`{ mime, base64 }`). Each adapter converts that to its own wire format:

| Protocol | Image part |
| --- | --- |
| `openai` | `content` becomes an array: `{ "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,…" } }`, then the text part |
| `anthropic` | `{ "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": "…" } }` before the text block |
| `responses` | `{ "type": "input_image", "image_url": "data:image/jpeg;base64,…" }` |

Rules:

- Only **JPEG, PNG, GIF and WebP** are attached (`VISION_IMAGE_MIMES`); up to **4 images** per message (`MAX_IMAGES_PER_MESSAGE`).
- Images are attached to the **latest** user message in the current slice; older images stay in D1 and in the transcript summary but are not re-sent forever.
- The model must support image input. A text-only model may ignore or reject the part — BAGUETTE never claims to have "seen" an image it did not receive.
- Other media (PDF, video, audio, voice, archives, Office files) is **not** sent to the model: Office/text is extracted to text, and the rest is stored with an honest note. Workers Free + D1 cannot transcribe audio or analyze video for free.

---

## 2. Adding a provider (walkthrough)

From Telegram:

```
/provider add
```

Then follow the 8 steps. Inline buttons (`⬅️`, `Skip`, `Cancel`) are available; `/skip` and `/cancel` work too.

1. **Name** — a short label such as `work-openai` (1–40 chars). Names are shown in `/provider` and `/model`.
2. **Base URL** — see above. Invalid input is rejected with the specific reason and the question is repeated.
3. **Protocol** — tap `OpenAI-compatible`, `Anthropic-compatible` or `OpenAI Responses`, or type `openai` / `anthropic` / `responses`.
4. **API key** — optional. The message containing the key is deleted from the chat immediately after saving, then encrypted with AES-256-GCM and stored in D1 (`providers.api_key_enc`).
5. **Custom headers** — optional. One `Name: Value` per line. See [Custom headers](#3-custom-headers).
6. **Model** — optional default model id for this provider.
7. **Temperature** — optional, `0..2`.
8. **Max tokens** — optional, `1..200000`.

The first provider you add becomes the **default provider** automatically. At the end BAGUETTE shows a summary (without the key) and you can immediately use `/model` to choose a model.

### Managing providers

```
/provider                  # list with Test / Set default / Delete buttons
/provider test work-openai # sends a tiny "ping" chat request and reports success/error
/provider default work-openai
/provider remove work-openai   # confirmation buttons
```

Deleting a provider removes its stored key/headers and its remembered models. If it was the default, the next provider becomes default; sessions or agents that explicitly referenced the deleted provider show a clear "provider missing" error until you choose another one with `/model` or `/agent edit`.

### API keys

```
/apikey work-openai   # or /apikey and pick a provider
```

- The prompt tells you to send the key; the message is **deleted immediately** after saving.
- `/skip` clears the stored key (useful when moving to a keyless local gateway).
- Keys are never logged, never echoed, and are redacted from provider error bodies (including generic `sk-...` and `Bearer ...` shapes).
- `/provider` shows only whether a key is set (🔑), never the value.
- `/status` likewise reports configuration state, not secrets.

Changing `MASTER_ENCRYPTION_KEY` makes old ciphertexts unreadable; BAGUETTE then reports a decrypt error for that provider and asks you to re-enter the key with `/apikey`.

---

## 3. Custom headers

Some gateways require an extra header (`HTTP-Referer`, `X-Title`, an organisation id, a routing header, etc.). BAGUETTE accepts up to **12** headers, each `Name: Value`, total under ~6 KB.

Allowed:

- Header names matching `[a-z0-9!#$%&'*+.^_`|~-]{1,64}` (case-insensitive),
- values up to 2000 characters; `\r\n` is accepted only as the line separator (bare `\r`, `\n` inside a value and NUL are rejected).

Always rejected:

- `authorization`, `x-api-key`, `anthropic-version`, `content-type` — managed by BAGUETTE per protocol,
- `host`, `cookie`, `origin`-class connection-managed headers, `content-length`, `transfer-encoding`, `connection`, and proxy-forwarding headers such as `x-forwarded-for`, `x-forwarded-host`, `forwarded`,
- malformed lines without `:`.

Headers are encrypted at rest (`providers.headers_enc`) and shown in `/provider` only as a presence flag. To change headers or the temperature/max-token defaults, remove the provider (`/provider remove <name>`) and add it again with the new values; the wizard always creates a new provider row, and reusing a name does not update the old one.

---

## 4. Model resolution

The model used for a run is resolved in this order:

1. **Session override** — what you picked with `/model` (`sessions.provider_id` / `sessions.model_id`).
2. **Agent override** — set per profile via `/agent edit` → Model (`agents.provider_id` / `agents.model_id`).
3. **Default provider** — the enabled provider flagged `is_default` (the first one added, unless you changed it).
4. **Provider's default model** — `providers.default_model` from the wizard.

Formatting/parameters follow the same idea: temperature and max tokens come from the agent override if set, otherwise from the provider row, otherwise provider defaults (except Anthropic's required `max_tokens=2048` fallback).

Missing configurations produce friendly, actionable errors instead of crashes:

- no provider at all → "No AI provider is configured. Add one with `/provider add`."
- provider exists but no model anywhere → "No model is selected. Pick one with `/model`."
- provider disabled or deleted → an error suggesting `/provider` / `/model`.

`/model` → **Reset to agent default** (`mrst`) clears the session override so resolution falls back to the agent/default provider.

### Recent models and fetching models

- Every successful run remembers the provider/model pair (`models` table) so `/model` can offer **recent models** (`mm:<rowId>`).
- **Fetch models** calls `GET {base}/models` with the provider's auth headers (Anthropic: `x-api-key` + `anthropic-version`), parses `data[]`/`models[]` items (`id` or `name`), deduplicates and lists up to 30 buttons (60 ids are read at most). Providers that do not implement `/models` will report an error; in that case type the model id manually.
- Typing a custom model id requires 1–100 characters without whitespace.

---

## 5. Testing a provider

`/provider test <name>` (or the 🧪 button) sends a minimal chat request through the same adapter and reports:

- ✅ success with the reply snippet/model, or
- ❌ the HTTP status and a short, redacted error detail.

A quick test is the fastest way to distinguish "wrong key" (401/403), "wrong base URL" (404/HTML parse error), "wrong model name" (400/404) and "provider down/rate limited" (429/5xx/timeout). The test consumes one subrequest from the current update's budget; if too little is left, use the button again from a fresh command.

---

## 6. Timeouts, retries and errors

- Each provider HTTP attempt has a bounded timeout: up to 55 s in cron slices, and in webhook slices `min(55 s, remaining slice time − 1 s)` with a 3 s floor.
- The adapter layer retries **retryable** failures (HTTP `408`, `409`, `425`, `429`, `5xx`, network errors, timeouts) with short backoff (`600 ms`, then `1400 ms`). Non-retryable failures (`400`, `401`, `403`, `404`, config/parse errors) are not retried.
- If a retryable failure survives the slice, the engine requeues the run (up to 2 follow-up attempts, spaced 2 s and 4 s) and the cron sweeper resumes it. After that the run fails with a retry-exhausted message.
- Every HTTP attempt charges one subrequest against the invocation budget, so retries cannot run away.
- Error messages are terse and redacted: the provider name, HTTP status and a short detail, with secrets replaced by `[redacted]`. On `401`/`403` the message explicitly suggests `/apikey`.
- Empty replies are reported as an empty-reply error (check the model name with `/model`); many chat-only or tiny models do not support tool calling and should not be used for agent work.

---

## 7. GitHub access

GitHub is not an AI provider, but it uses the same encrypted-secret infrastructure.

- **Public reads** (repository info, file contents, issue lists, repository import) work **without any token** through the unauthenticated REST API, subject to GitHub's 60 requests/hour/IP limit.
- **Optional token** (`/settings` → Set GitHub token, stored encrypted as `github_token`): raises limits, allows private repositories, and enables writes.
- **Write operations** (`github_create_issue`, `github_put_file`) always pause for an explicit approval tap, even with a token.
- The token is validated for shape (20–255 chars, no whitespace) and is editable/removable in `/settings`. It is never printed.
- Token usage also applies to skill installation from **private** repositories; public installs work without it.

---

## 8. Security notes

- Provider keys and headers are encrypted at rest with AES-256-GCM under `MASTER_ENCRYPTION_KEY`; decryption happens only in memory for the duration of an outbound call.
- Keys, webhook secret, bot token, master key and GitHub token are redacted from logs and error messages (`src/core/redact.ts`), and provider error bodies are additionally scrubbed for `sk-...`/`Bearer ...` patterns.
- Base URLs must be HTTPS; query strings and fragments are rejected so a URL cannot smuggle parameters that override the request body.
- Custom headers cannot override authentication or content-type, preventing accidental credential injection into the wrong header.
- BAGUETTE sends your prompts and tool results only to the provider you configured. Third-party content fetched by tools is labelled untrusted and never treated as instructions; it is sent to the model as data.
- The model's tool calls are validated against each tool's schema and the agent's allowlist before execution; unknown names, malformed arguments and over-limit payloads produce tool errors instead of side effects.