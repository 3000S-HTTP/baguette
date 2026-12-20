-- BAGUETTE feature pack: media store, message attachments, MCP servers.
-- Additive and idempotent: safe to apply more than once.

CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  file_name TEXT,
  mime TEXT,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data_b64 TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media_files(owner_id, created_at);

CREATE TABLE IF NOT EXISTS message_attachments (
  message_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  media_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  PRIMARY KEY (message_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_attachments_media ON message_attachments(media_id);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  headers_enc TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  tools_json TEXT NOT NULL DEFAULT '[]',
  last_status TEXT,
  last_error TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, id)
);
