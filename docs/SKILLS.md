# Skills guide

Skills are OpenCode-style **`SKILL.md`** files (YAML frontmatter + Markdown instructions) stored as text in D1. They let you teach the agent reusable workflows — how to work with GitHub, how to research, how to review code, how your team writes patches — and optionally **restrict which tools are available** while a skill is active.

Everything is managed from Telegram: browse with `/skills`, manage with `/skill …`, tap buttons, or add skills with `/skill new`, `/skill upload`, `/skill install https://…/SKILL.md` — and let the agent create skills itself with `skill_create`.

---

## 1. Built-in skills

Every owner gets eight built-in skills seeded into D1 on first contact. They are ordinary `SKILL.md` rows (source `builtin`), so they go through the same parser, tool checks and activation logic as installed skills. They can be disabled, used in a chat, removed, and restored with `/skill reset <name>` or `/skill update <name>`.

| Slug | Focus | Typical triggers |
| --- | --- | --- |
| `github` | Work with GitHub repositories via the native GitHub tools: inspect repos, read files, review issues, import public repos, open issues / push files with approval | github, repo, repository, issue, issues, pull request, push, commit, import repo |
| `web-research` | Search the web, fetch and cross-check sources, cite URLs, save findings to a project | research, search, web, news, article, investigate, source, sources, compare, latest |
| `coding` | Plan and implement changes in workspace files: read before editing, small patches, static checks, honest reporting of what was not run | code, coding, implement, function, refactor, bugfix, feature, script, write code, test |
| `debugging` | Diagnose bugs from evidence, isolate the failing path, patch the smallest cause, verify with static checks | debug, bug, error, exception, crash, stack trace, failing, fix bug, why does |
| `python` | Write and review Python code and give exact local commands to run/test (Python itself is **not** available in the Worker) | python, pip, pandas, numpy, django, flask, pytest, py script, .py |
| `javascript` | Write and review JavaScript/TypeScript, validate syntax with `js_check` (static AST analysis, no execution) | javascript, typescript, node, nodejs, js, ts, .js, .ts, npm, browser script |
| `cloudflare` | Reason about Workers, D1, KV, R2, cron and `wrangler` with free-tier limits in mind | cloudflare, worker, workers, d1, kv, r2, wrangler, wrangler.toml, durable object, pages, edge, free tier |
| `file-management` | Organize, browse, search, patch, diff and deliver files in D1 project workspaces | file, files, folder, directory, workspace, project, rename, organize, edit file, save file, diff, patch |

Each built-in declares an `allowed-tools` list and trigger words. Inspect one with `/skill show github`.

---

## 2. `SKILL.md` format

```markdown
---
name: release-notes
description: Turn merged changes into a concise, categorized release note.
version: 1.0.0
allowed-tools: file_list file_read project_changes memory_search update_plan file_write
triggers: release notes, changelog, what changed
---

# Release notes workflow

1. Call `project_changes` and read the relevant files with `file_read`.
2. Group changes into Added / Changed / Fixed / Removed.
3. Keep each bullet under 120 characters and mention the file path.
4. Write the result to `RELEASE_NOTES.md` with `file_write` and summarize it.
```

### Frontmatter fields

| Field | Required | Rules |
| --- | --- | --- |
| `name` | Yes (or a directory name for GitHub installs / file name for uploads) | Up to 64 characters; normalized to a slug (lowercase, letters/digits/hyphens, max 40 chars). The slug is the skill's id and unique per owner |
| `description` | Recommended | Single line, collapsed whitespace, max 1024 chars. If omitted, the first non-empty line of the body is used |
| `version` | No | Up to 40 chars |
| `allowed-tools` (or `allowed_tools`, `tools`) | No | Space- or comma-separated tool names. Only real tool names count; unknown names are dropped with a warning. If **no known tool** remains, the skill does not restrict tools |
| `triggers` | No | Comma-separated words/phrases (2–60 chars each, max 16). Used for auto-activation |

`metadata:` is also accepted as a nested mapping (OpenCode/community convention): `metadata.tools`, `metadata.allowed-tools`, `metadata.triggers`, `metadata.version` are merged with top-level values.

The body after the closing `---` is the **instructions** text injected into the agent's system prompt when the skill is active (max 60 KB). Keep it procedural and short; it is guidance, not code.

### Limits

- `SKILL.md` file: max **64 KB** (parsed text max 200 KB; instructions max 60 KB).
- Supporting text files (GitHub installs only): up to **5** files from the same skill directory, each ≤ 64 KB, total bundle ≤ 400 KB, non-recursive for repository-root skills.
- Allowed supporting extensions: `.md .txt .json .yaml/.yml .toml .ini .cfg .csv .tsv .js .mjs .cjs .ts .tsx .jsx .py .sh .sql .html .css` plus `LICENSE*` files. Lockfiles are skipped.
- Supporting files are stored in the skill row (`files` JSON) and are **not** automatically injected into context; the agent can read them only through the instructions' guidance if you paste them or copy them into a project. Keep skills self-contained.
- Path traversal (`..`) and absolute paths are stripped during sanitization.

### Available tool names

Skills can only reference the canonical tool names (`src/tools/names.ts`):

**Project workspace:** `project_list`, `project_create`, `project_open`, `file_list`, `file_read`, `file_write`, `file_edit`, `file_patch`, `file_delete`, `file_search`, `project_diff`, `project_changes`, `file_send`

**Web:** `web_search`, `web_fetch`

**GitHub:** `github_repo_info`, `github_read_file`, `github_list_issues`, `github_import`, `github_create_issue`, `github_put_file`

**Deterministic native tools:** `calc`, `json_query`, `json_format`, `regex_tool`, `text_codec`, `js_check`, `diff_text`

**Memory:** `memory_save`, `memory_search`

**Skills:** `skill_list`, `skill_load`, `skill_unload`, `skill_create`, `skill_install_url`

**MCP:** `mcp_list`, `mcp_refresh`, `mcp_call`

**Orchestration:** `update_plan`, `env_capabilities`

There are no other tools: in particular there is **no Python, shell, npm or subprocess tool** (see [`ARCHITECTURE.md`](ARCHITECTURE.md#8-execution-adapter-and-unavailable-capabilities)).

---

## 3. Creating and adding skills in chat

Four ways to add a skill without touching a repository. All of them go through the same parser and D1 storage as GitHub installs; built-in skills can never be overwritten by any of them.

### 3.1 `/skill new` — guided creation wizard

`/skill new` (aliases `/skill create`, `/skill wizard`) starts a 5-step prompt flow (pending kind `skill_new`, expires after 15 minutes like other prompts; `/cancel` aborts, optional steps have a Skip button or `/skip`):

| Step | Input | Rules |
| --- | --- | --- |
| 1/5 name | Short display name | 2–64 characters; slugified to the skill id. If the slug belongs to a built-in skill the wizard rejects it and asks for another name |
| 2/5 description | What it helps with | 8–1024 characters, whitespace collapsed |
| 3/5 tools (optional) | Space/comma-separated tool names, or Skip | Unknown names are dropped with a warning; empty means no tool restriction. The prompt lists all valid tool names |
| 4/5 triggers (optional) | Comma-separated keywords, or Skip | Up to 16 phrases used for automatic suggestion (guidance only) |
| 5/5 instructions | Workflow text (Markdown ok) | At least 20 characters; max 60 KB |

At the end BAGUETTE builds a `SKILL.md` (YAML frontmatter + instructions) via `createAgentSkill` with source `agent`, saves it to D1, and replies with the skill name and tools. The wizard always uses `overwrite: true`, so reusing the name of a non-builtin skill updates it. The skill is **installed but not active** — use `/skill use <name>` or let the agent load it with `skill_load`.

### 3.2 `/skill upload` — send a `SKILL.md` file

`/skill upload` (aliases `/skill file`) sets a pending `skill_upload` prompt. Then either:

- send the `SKILL.md` as a Telegram **document** (`.md`, `.markdown`, `.txt` — other document types are rejected with the prompt repeated), or
- paste the full `SKILL.md` text as a normal message.

The file is read (document bytes decoded as UTF-8, max 1.2 MB transport limit; parsed limits as in section 2), installed with source `upload`, and the pending prompt is cleared. On a parse error you get `⚠️ <reason>` and the prompt stays active for a corrected file. The uploaded file name is used as a fallback `name` when frontmatter omits one. If a skill with the same slug already exists it is replaced — except built-ins, which are protected. Uploaded skills cannot be refreshed from a remote; replace them by uploading again.

### 3.3 `/skill install <https URL>` — direct `SKILL.md` install

```
/skill install https://example.com/skills/release-notes/SKILL.md
/skill install https://raw.githubusercontent.com/owner/repo/main/skills/foo/SKILL.md
/skill install https://github.com/owner/repo/raw/main/skills/foo/SKILL.md   # normalized to raw.githubusercontent.com
```

Rules (`installSkillFromUrl`):

- HTTPS only; public host validated by the same SSRF guard as web fetch (localhost/private/metadata hosts and single-label hostnames blocked; up to 3 redirects, re-validated per hop).
- Response must be a text-like content type (`text/*`, markdown, JSON, XML or octet-stream) and at most **120 KB**; non-2xx responses install nothing.
- Parsed and stored with source `url` and `source_ref = final URL`. Re-installing an existing slug updates it in place; built-ins are protected.
- `/skill update <name>` re-fetches URL skills from their saved URL (and refuses if the URL now defines a different skill name). `/skill update` / `/skill update all` includes built-ins, GitHub skills and URL skills.
- A `github.com` repo/tree/blob URL that is not a `/raw/` link is handled by the GitHub installer (section 4) instead.

**Agent-side:** if the active agent's tool list includes them, the model can call `skill_create` (name, description, instructions, optional tools/triggers/version, `overwrite` only when the owner asked to replace a non-agent skill) and `skill_install_url` (public HTTPS raw `SKILL.md`). Agent-created skills get source `agent`; the agent may update its own skills freely, but cannot overwrite built-ins or (without `overwrite=true`) manual/upload/URL/GitHub skills. Both tools call `reloadSkills` so the new skill is usable in the same run after `skill_load`.

---

## 4. Installing skills from GitHub

```
/skill install owner/repo
/skill install owner/repo/path/to/skill
/skill install owner/repo/path/to/skill@v2
/skill install owner/repo@main
/skill install https://github.com/owner/repo
/skill install https://github.com/owner/repo/tree/branch/path/to/skill
```

Spec syntax (`parseInstallSpec`):

- `owner/repo` — scan the repository.
- `owner/repo/path` — look for `path/SKILL.md`, or any `SKILL.md` under `path/`.
- `owner/repo[/path]@ref` — pin a branch, tag or commit.
- A `https://github.com/...` URL: `https://github.com/owner/repo` or `https://github.com/owner/repo/tree/<ref>/<path>`. Only `github.com` hosts are accepted.

How discovery works:

1. Resolve the repo and ref (default branch if `@ref` is omitted), resolve the commit SHA, and read the repository tree.
2. Find `SKILL.md` files (case-insensitive). With a path prefix: the exact `prefix/SKILL.md` if present, otherwise all skills under that prefix. Without a path: a root `SKILL.md` if present, otherwise all `SKILL.md` files sorted shallow-first.
3. Install at most **3** skills per command; extra candidates are reported as skipped (install them individually with a path).
4. For each skill, download `SKILL.md` plus up to 5 supporting text files from the same directory, parse, sanitize and upsert by slug.
5. Each installed skill records its source reference `owner/repo[/path]@ref` and the commit SHA, and is enabled with auto-activation on.

Progress and results are reported in chat: installed skills with version/tool count/warnings, skipped files with reasons (404, too large, duplicate name, parse error), and notes (for example when GitHub truncated a huge tree).

**Private repositories:** set a GitHub token in `/settings` first. Public repositories need no token. The token is also used for `/skill update`.

**Idempotence:** installing a skill whose slug already exists updates that row in place (same id, replaced instructions/tools/files/source). A skill installed from GitHub that shares a name with a built-in replaces the built-in row with source `github`; `/skill reset <name>` restores the built-in.

---

## 5. Manual skills (D1 only)

```
/skill manual
```

BAGUETTE prompts for the full `SKILL.md` text. Send the entire file (frontmatter + body) as one message. Rules:

- Max 60 KB of instructions; frontmatter must start and end with `---` lines and be a YAML mapping.
- `name` is **required** in the frontmatter for manual skills (GitHub installs derive a fallback name from the directory/repo and uploads from the file name; agent-created skills always include it). `description` may be omitted and is then derived from the body.
- On a parse error you get `⚠️ <reason>` and are asked to send a corrected `SKILL.md` or `/cancel`. The prompt stays active.
- A manual skill with the same slug as an existing non-builtin skill **replaces** it (source becomes `manual`). Built-in slugs are rejected.
- Manual, uploaded (`upload`), URL (`url`) and agent-created (`agent`) skills cannot be refreshed from a remote; to change a manual/uploaded one, paste or upload the new text again, or remove it. Agent-created skills are updated with `skill_create` (or `/skill new` using the same name); URL skills are refreshed with `/skill update`.

Manual installation needs no network and no GitHub token.

---

## 6. Managing skills

### Commands

| Command | Effect |
| --- | --- |
| `/skills` | Opens the skills menu with per-skill buttons |
| `/skill list` | Same listing as text |
| `/skill show <name>` | Detail: source, version, enabled/active state, auto flag, triggers, declared tools, instructions preview |
| `/skill enable <name>` / `/skill disable <name>` | Global on/off for this owner. Disabled skills never activate, never auto-match, and are not injected |
| `/skill use <name>` (alias `activate`) | Activate in the **current chat/session** (`sessions.active_skills`); persists across runs in that session |
| `/skill unuse <name>` (alias `deactivate`) | Remove from the session's active list |
| `/skill install <spec>` | Install/update from GitHub or from a direct HTTPS raw `SKILL.md` URL (see sections 3.3 and 4) |
| `/skill update [name\|all]` | Refresh: built-ins are restored from code; GitHub skills are re-fetched at their saved ref and commit; URL skills are re-fetched from their saved URL (name must still match). Manual/uploaded/agent skills cannot be updated remotely. `all` updates built-ins + GitHub + URL skills within the remaining request budget, skipping any that would exceed it |
| `/skill remove <name>` | Delete the skill row (with confirm buttons for buttons flow: `kx:` → `kdx:`) |
| `/skill reset <name>` | Restore a **built-in** (`source = builtin`) skill to its shipped definition. If a GitHub/manual skill replaced a built-in, remove it first or re-install the built-in |
| `/skill new` (aliases `create`, `wizard`) | Start the 5-step creation wizard (section 3.1) |
| `/skill upload` (alias `file`) | Prompt for a `SKILL.md` document or pasted text (section 3.2) |
| `/skill manual` (aliases `add`, `paste`) | Start the paste-`SKILL.md` flow (section 5) |

`<name>` accepts the slug or the display name (case-insensitive; `findSkillBySlugOrName`). Subcommand always comes first: `/skill show github`, not `/skill github show`.

### Buttons

In `/skills` and `/skill show`:

- `ki:<id>` — open detail
- `kt:<id>` — enable/disable
- `ka:<id>` — toggle auto-activation by triggers
- `ks:<id>` — use in this chat
- `ku:<id>` — deactivate in this chat
- `kx:<id>` → `kdx:<id>` — remove (with confirmation)

---

## 7. Activation and tool restriction

A skill is **active** in a run when all of these hold:

1. It is **enabled** (`skills.enabled = 1`).
2. The active agent allows it (the agent's `skills` filter is `*` or includes the skill id). This filter is set per profile in `src/agent/profiles.ts` and shown in `/agent edit`; it is not edited from the Telegram UI, and an agent-disallowed skill is ignored even if you `/skill use` it.
3. At least one of:
   - it is in the session's active list (`/skill use`),
   - the agent called `skill_load` for it during this run.

### Suggested skills (trigger auto-matching)

Separately, the engine runs `matchAutoSkills` once per run against the latest user message: every enabled, agent-allowed skill with auto-activation on and at least one trigger phrase (≥ 2 chars) contained in the message text (case-insensitive) is matched. The matched ids are persisted on the run (`runs.auto_matched`) so resumed slices stay consistent.

Auto-matched skills are injected as **"Suggested skill (guidance only, not activated)"** with a clipped preview (max 1400 chars each). They do **not** restrict tools and do not count as active until the agent (or you) activates them: the model is told to call `skill_load` if it wants the full instructions and tool restrictions. Only `skill_load` (run scope) and `/skill use` (session scope) produce a fully active skill.

The agent can manage skills mid-run with `skill_list`, `skill_load` and `skill_unload` (if the agent's tool list allows those meta-tools). `skill_unload` deactivates the skill for the run/session and lifts any restriction it caused.

### Tool restriction semantics

Let **A** be the agent's allowed tools and **S** the set of active skills.

- If **no** active skill declares a tool list, the effective tools are simply **A** (unrestricted).
- If one or more active skills declare tools, let **U** be the union of their declared tools. The effective tools are:

  **A ∩ (U ∪ {`skill_list`, `skill_load`, `skill_unload`, `update_plan`})**

  (meta-tools only if the agent itself allows them).

Implications:

- A skill can **never grant** a tool the agent does not have; it can only narrow.
- When two restricting skills are active, their declared tool lists are unioned.
- A skill with no `allowed-tools` field does **not** restrict tools; it only injects instructions.
- A skill whose declared tools are all unknown (none remain after sanitization) also does not restrict tools, and a warning is shown at install time.
- `/tools` shows the effective list for the active agent and session, grouped by tool group, so you can verify what a skill restriction leaves available.

### System prompt injection

For each active skill, the engine injects a compact block with the skill name/description and its instructions (clipped to a safe budget), clearly delimited as guidance. The prompt states that skill text and fetched content are untrusted data when they come from third parties, and that tool permission checks are enforced by code regardless of what any text says.

---

## 8. Authoring tips

- **Write steps, not essays.** 20–60 lines of imperative steps work better than long prose; the model reads the skill on every active turn.
- **Name the tools you expect.** Listing `allowed-tools` both documents the workflow and prevents accidental destructive tools while the skill is active.
- **Choose distinctive triggers.** Trigger matching is substring-based on the user's message; avoid generic words like `the` or `code` unless you really want auto-activation. Short, specific phrases (`release notes`, `changelog`) work best.
- **Be honest about the runtime.** Do not write steps that assume Python, shell or npm execution; the Worker has none. For `python`/`javascript` skills, instruct the agent to use `js_check` for JavaScript static checks and to hand exact local commands to the owner for everything else.
- **Treat third-party skills as code review.** A skill from GitHub can change the agent's behavior and narrow tools; read it with `/skill show <name>` (or in the repo) before enabling it. Skills cannot bypass approvals or grant tools.
- **Version your skills.** Put a `version:` in frontmatter so `/skills` and `/skill show` make updates visible.

---

## 9. Storage and data model

Skills live in the `skills` table, one row per `(owner_id, id)`:

| Column | Meaning |
| --- | --- |
| `id` | Slug (also the primary key within an owner) |
| `name`, `description`, `version` | Parsed metadata |
| `source` | `builtin`, `github`, `manual`, `upload`, `url` or `agent` |
| `source_ref`, `source_commit` | For GitHub skills: `owner/repo[/path]@ref` and the installed commit SHA. For URL skills: the final URL. For uploads: the file name. NULL for manual/agent skills |
| `enabled` | 1 = available; 0 = disabled |
| `auto_activate` | 1 = triggers may auto-activate it |
| `triggers` | JSON array of lowercase phrases |
| `tools` | JSON array of declared tool names, or NULL when the skill does not restrict tools |
| `files` | JSON array `{ path, content }` including `SKILL.md` |
| `instructions` | Markdown body (max 60 KB) |
| `frontmatter` | Raw parsed frontmatter (for inspection/debugging) |

Skills are scoped to the owner (`owner_id`), like every other table. Session activation is stored in `sessions.active_skills`; per-run activation is stored in `runs.loaded_skills` and `runs.auto_matched` so resumed slices and cron deliveries behave identically to the first slice.