-- BAGUETTE initial schema (Cloudflare D1 / SQLite).
-- Additive and idempotent: safe to apply more than once.

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  owner_id TEXT PRIMARY KEY,
  language TEXT NOT NULL DEFAULT 'en',
  active_session_id TEXT,
  active_project_id TEXT,
  active_agent_id TEXT NOT NULL DEFAULT 'general',
  pending_state TEXT,
  last_webhook_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS secrets (
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, name)
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'openai',
  base_url TEXT NOT NULL,
  api_key_enc TEXT,
  headers_enc TEXT,
  default_model TEXT,
  temperature REAL,
  max_tokens INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_providers_owner ON providers(owner_id);

CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  label TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models(owner_id, provider_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_models_unique ON models(owner_id, provider_id, model_id);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  tools TEXT NOT NULL,
  skills TEXT NOT NULL,
  provider_id TEXT,
  model_id TEXT,
  temperature REAL,
  max_tokens INTEGER,
  is_builtin INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT 'general',
  provider_id TEXT,
  model_id TEXT,
  project_id TEXT,
  active_skills TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  summary_upto INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id, updated_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_calls TEXT,
  tool_call_id TEXT,
  tool_name TEXT,
  is_error INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  status TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  provider_id TEXT,
  model_id TEXT,
  project_id TEXT,
  language TEXT NOT NULL DEFAULT 'en',
  step_count INTEGER NOT NULL DEFAULT 0,
  max_steps INTEGER NOT NULL DEFAULT 12,
  plan TEXT,
  state_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  lease_owner TEXT,
  lease_until INTEGER,
  resume_at INTEGER NOT NULL DEFAULT 0,
  progress_message_id INTEGER,
  progress_text TEXT,
  last_progress_at INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  result_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_active ON runs(status, resume_at, lease_until);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, status);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  preview TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE (run_id, tool_call_id)
);
CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id, status);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  github_repo TEXT,
  source_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id, updated_at);

CREATE TABLE IF NOT EXISTS project_files (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS project_changes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  path TEXT NOT NULL,
  action TEXT NOT NULL,
  old_sha TEXT,
  new_sha TEXT,
  old_content TEXT,
  new_content TEXT,
  diff TEXT NOT NULL DEFAULT '',
  summary TEXT,
  source TEXT NOT NULL DEFAULT 'agent',
  run_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_project ON project_changes(project_id, created_at);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  project_id TEXT,
  session_id TEXT,
  kind TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL,
  importance INTEGER NOT NULL DEFAULT 3,
  source TEXT NOT NULL DEFAULT 'agent',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_memories_owner ON memories(owner_id, scope);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  version TEXT,
  source TEXT NOT NULL DEFAULT 'builtin',
  source_ref TEXT,
  source_commit TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  auto_activate INTEGER NOT NULL DEFAULT 1,
  triggers TEXT NOT NULL DEFAULT '[]',
  tools TEXT,
  files TEXT NOT NULL,
  instructions TEXT NOT NULL,
  frontmatter TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, id)
);

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL
);
