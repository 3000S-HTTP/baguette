# Skills guide

Skills are OpenCode-style **`SKILL.md`** files (YAML frontmatter + Markdown instructions) stored as text in D1. They let you teach the agent reusable workflows — how to work with GitHub, how to research, how to review code, how your team writes patches — and optionally **restrict which tools are available** while a skill is active.

Everything is managed from Telegram: browse with `/skills`, manage with `/skill …`, or tap buttons.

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
| `name` | Yes (or a directory name for GitHub installs) | Up to 64 characters; normalized to a slug (lowercase, letters/digits/hyphens, max 40 chars). The slug is the skill's id and unique per owner |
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

**Skills:** `skill_list`, `skill_load`, `skill_unload`

**Orchestration:** `update_plan`, `env_capabilities`

There are no other tools: in particular there is **no Python, shell, npm or subprocess tool** (see [`ARCHITECTURE.md`](ARCHITECTURE.md#8-execution-adapter-and-unavailable-capabilities)).

---

## 3. Installing skills from GitHub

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

## 4. Manual skills (D1 only)

```
/skill manual
```

BAGUETTE prompts for the full `SKILL.md` text. Send the entire file (frontmatter + body) as one message. Rules:

- Max 60 KB of instructions; frontmatter must start and end with `---` lines and be a YAML mapping.
- `name` is **required** in the frontmatter for manual skills (only GitHub installs derive a fallback name from the directory/repo). `description` may be omitted and is then derived from the body.
- On a parse error you get `⚠️ <reason>` and are asked to send a corrected `SKILL.md` or `/cancel`. The prompt stays active.
- A manual skill with the same slug as an existing one **replaces** it (source becomes `manual (D1)`).
- Manual skills cannot be updated from a remote; to change one, paste the new text with `/skill manual` again, or remove it.

Manual installation needs no network and no GitHub token.

---

## 5. Managing skills

### Commands

| Command | Effect |
| --- | --- |
| `/skills` | Opens the skills menu with per-skill buttons |
| `/skill list` | Same listing as text |
| `/skill show <name>` | Detail: source, version, enabled/active state, auto flag, triggers, declared tools, instructions preview |
| `/skill enable <name>` / `/skill disable <name>` | Global on/off for this owner. Disabled skills never activate, never auto-match, and are not injected |
| `/skill use <name>` (alias `activate`) | Activate in the **current chat/session** (`sessions.active_skills`); persists across runs in that session |
| `/skill unuse <name>` (alias `deactivate`) | Remove from the session's active list |
| `/skill install <spec>` | Install/update from GitHub (see above) |
| `/skill update [name\|all]` | Refresh: built-ins are restored from code; GitHub skills are re-fetched at their saved ref and commit. Manual skills cannot be updated. `all` updates built-ins + GitHub skills within the remaining request budget, skipping any that would exceed it |
| `/skill remove <name>` | Delete the skill row (with confirm buttons for buttons flow: `kx:` → `kdx:`) |
| `/skill reset <name>` | Restore a **built-in** (`source = builtin`) skill to its shipped definition. If a GitHub/manual skill replaced a built-in, remove it first or re-install the built-in |
| `/skill manual` | Start the paste-`SKILL.md` flow |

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

## 6. Activation and tool restriction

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

## 7. Authoring tips

- **Write steps, not essays.** 20–60 lines of imperative steps work better than long prose; the model reads the skill on every active turn.
- **Name the tools you expect.** Listing `allowed-tools` both documents the workflow and prevents accidental destructive tools while the skill is active.
- **Choose distinctive triggers.** Trigger matching is substring-based on the user's message; avoid generic words like `the` or `code` unless you really want auto-activation. Short, specific phrases (`release notes`, `changelog`) work best.
- **Be honest about the runtime.** Do not write steps that assume Python, shell or npm execution; the Worker has none. For `python`/`javascript` skills, instruct the agent to use `js_check` for JavaScript static checks and to hand exact local commands to the owner for everything else.
- **Treat third-party skills as code review.** A skill from GitHub can change the agent's behavior and narrow tools; read it with `/skill show <name>` (or in the repo) before enabling it. Skills cannot bypass approvals or grant tools.
- **Version your skills.** Put a `version:` in frontmatter so `/skills` and `/skill show` make updates visible.

---

## 8. Storage and data model

Skills live in the `skills` table, one row per `(owner_id, id)`:

| Column | Meaning |
| --- | --- |
| `id` | Slug (also the primary key within an owner) |
| `name`, `description`, `version` | Parsed metadata |
| `source` | `builtin`, `github` or `manual` |
| `source_ref`, `source_commit` | For GitHub skills: `owner/repo[/path]@ref` and the installed commit SHA |
| `enabled` | 1 = available; 0 = disabled |
| `auto_activate` | 1 = triggers may auto-activate it |
| `triggers` | JSON array of lowercase phrases |
| `tools` | JSON array of declared tool names, or NULL when the skill does not restrict tools |
| `files` | JSON array `{ path, content }` including `SKILL.md` |
| `instructions` | Markdown body (max 60 KB) |
| `frontmatter` | Raw parsed frontmatter (for inspection/debugging) |

Skills are scoped to the owner (`owner_id`), like every other table. Session activation is stored in `sessions.active_skills`; per-run activation is stored in `runs.loaded_skills` and `runs.auto_matched` so resumed slices and cron deliveries behave identically to the first slice.