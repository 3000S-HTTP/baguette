import type { D1PreparedStatement } from '../env.js';
import { Db, changesOf, newId, nowIso, parseJson } from '../core/db.js';
import { attachmentInsertStatements, type AttachmentInput } from '../media/store.js';
import type {
  AgentRow,
  ApprovalRow,
  Language,
  MessageRow,
  ModelRow,
  Protocol,
  ProviderRow,
  RunRow,
  RunState,
  SessionRow,
  SettingsRow,
  ToolCallRecord,
} from './types.js';

/* ------------------------------------------------------------------ settings */

export async function getSettings(db: Db, ownerId: string): Promise<SettingsRow | null> {
  return db.first<SettingsRow>('SELECT * FROM settings WHERE owner_id = ?', ownerId);
}

export async function ensureSettingsRow(db: Db, ownerId: string): Promise<void> {
  const now = nowIso();
  await db.run(
    `INSERT OR IGNORE INTO settings (owner_id, language, active_agent_id, created_at, updated_at)
     VALUES (?, 'en', 'general', ?, ?)`,
    ownerId,
    now,
    now,
  );
}

/**
 * Creates the per-chat UI settings row for an allowlisted Telegram account.
 *
 * `settings.owner_id` is the Telegram chat id (for private chats this equals the
 * sender's user id). The first configured owner (`tenantOwnerId`) keeps the
 * original row, so existing deployments need no migration. Additional accounts
 * start from the tenant's shared preferences (language, active session,
 * project, agent) but get their own pending input flow, so two people cannot
 * overwrite each other's wizard state.
 */
export async function ensureChatSettingsRow(db: Db, tenantOwnerId: string, chatId: string): Promise<SettingsRow | null> {
  const existing = await getSettings(db, chatId);
  if (existing) return existing;
  const tenant = chatId === tenantOwnerId ? existing : await getSettings(db, tenantOwnerId);
  const now = nowIso();
  await db.run(
    `INSERT OR IGNORE INTO settings
       (owner_id, language, active_session_id, active_project_id, active_agent_id, pending_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    chatId,
    tenant?.language ?? 'en',
    tenant?.active_session_id ?? null,
    tenant?.active_project_id ?? null,
    tenant?.active_agent_id ?? 'general',
    now,
    now,
  );
  return getSettings(db, chatId);
}

export type SettingsPatch = Partial<{
  language: Language;
  active_session_id: string | null;
  active_project_id: string | null;
  active_agent_id: string;
  pending_state: string | null;
  last_webhook_at: string | null;
}>;

export async function updateSettings(db: Db, ownerId: string, patch: SettingsPatch): Promise<void> {
  const keys = Object.keys(patch) as Array<keyof SettingsPatch>;
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => patch[k] ?? null);
  await db.run(`UPDATE settings SET ${sets}, updated_at = ? WHERE owner_id = ?`, ...values, nowIso(), ownerId);
}

/* ----------------------------------------------------------------- providers */

export async function listProviders(db: Db, ownerId: string): Promise<ProviderRow[]> {
  return db.all<ProviderRow>('SELECT * FROM providers WHERE owner_id = ? ORDER BY is_default DESC, created_at ASC', ownerId);
}

export async function getProvider(db: Db, ownerId: string, id: string): Promise<ProviderRow | null> {
  return db.first<ProviderRow>('SELECT * FROM providers WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function getDefaultProvider(db: Db, ownerId: string): Promise<ProviderRow | null> {
  return db.first<ProviderRow>(
    `SELECT * FROM providers WHERE owner_id = ? AND enabled = 1 ORDER BY is_default DESC, created_at ASC LIMIT 1`,
    ownerId,
  );
}

export type NewProvider = {
  name: string;
  protocol: Protocol;
  base_url: string;
  api_key_enc: string | null;
  headers_enc: string | null;
  default_model: string | null;
  temperature: number | null;
  max_tokens: number | null;
  is_default: boolean;
};

export async function createProvider(db: Db, ownerId: string, input: NewProvider): Promise<string> {
  const id = newId('p', 8);
  const now = nowIso();
  const statements: D1PreparedStatement[] = [];
  if (input.is_default) {
    statements.push(db.stmt('UPDATE providers SET is_default = 0 WHERE owner_id = ?', ownerId));
  }
  statements.push(
    db.stmt(
      `INSERT INTO providers (id, owner_id, name, protocol, base_url, api_key_enc, headers_enc, default_model, temperature, max_tokens, enabled, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      id,
      ownerId,
      input.name,
      input.protocol,
      input.base_url,
      input.api_key_enc,
      input.headers_enc,
      input.default_model,
      input.temperature,
      input.max_tokens,
      input.is_default ? 1 : 0,
      now,
      now,
    ),
  );
  await db.batch(statements);
  return id;
}

export type ProviderPatch = Partial<{
  name: string;
  protocol: Protocol;
  base_url: string;
  api_key_enc: string | null;
  headers_enc: string | null;
  default_model: string | null;
  temperature: number | null;
  max_tokens: number | null;
  enabled: number;
  is_default: number;
}>;

export async function updateProvider(db: Db, ownerId: string, id: string, patch: ProviderPatch): Promise<void> {
  const keys = Object.keys(patch) as Array<keyof ProviderPatch>;
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch[k] === undefined ? null : patch[k]));
  await db.run(`UPDATE providers SET ${sets}, updated_at = ? WHERE owner_id = ? AND id = ?`, ...values, nowIso(), ownerId, id);
}

export async function setDefaultProvider(db: Db, ownerId: string, id: string): Promise<void> {
  await db.batch([
    db.stmt('UPDATE providers SET is_default = 0, updated_at = ? WHERE owner_id = ?', nowIso(), ownerId),
    db.stmt('UPDATE providers SET is_default = 1, enabled = 1, updated_at = ? WHERE owner_id = ? AND id = ?', nowIso(), ownerId, id),
  ]);
}

export async function deleteProvider(db: Db, ownerId: string, id: string): Promise<void> {
  const now = nowIso();
  await db.batch([
    db.stmt('DELETE FROM providers WHERE owner_id = ? AND id = ?', ownerId, id),
    db.stmt('DELETE FROM models WHERE owner_id = ? AND provider_id = ?', ownerId, id),
    db.stmt("UPDATE agents SET provider_id = NULL, updated_at = ? WHERE owner_id IN ('*', ?) AND provider_id = ?", now, ownerId, id),
    db.stmt('UPDATE sessions SET provider_id = NULL, updated_at = ? WHERE owner_id = ? AND provider_id = ?', now, ownerId, id),
  ]);
}

/* -------------------------------------------------------------------- models */

export async function listModels(db: Db, ownerId: string, providerId?: string): Promise<ModelRow[]> {
  if (providerId) {
    return db.all<ModelRow>(
      'SELECT * FROM models WHERE owner_id = ? AND provider_id = ? ORDER BY last_used_at DESC, created_at ASC LIMIT 40',
      ownerId,
      providerId,
    );
  }
  return db.all<ModelRow>(
    'SELECT * FROM models WHERE owner_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 24',
    ownerId,
  );
}

export async function getModel(db: Db, ownerId: string, id: string): Promise<ModelRow | null> {
  return db.first<ModelRow>('SELECT * FROM models WHERE owner_id = ? AND id = ?', ownerId, id);
}

/** Inserts a model row if new; returns its stable id. */
export async function rememberModel(
  db: Db,
  ownerId: string,
  providerId: string,
  modelId: string,
  opts: { label?: string | null; touch?: boolean } = {},
): Promise<string> {
  const existing = await db.first<ModelRow>(
    'SELECT * FROM models WHERE owner_id = ? AND provider_id = ? AND model_id = ?',
    ownerId,
    providerId,
    modelId,
  );
  const now = nowIso();
  if (existing) {
    if (opts.touch) {
      await db.run('UPDATE models SET last_used_at = ?, label = COALESCE(?, label) WHERE id = ?', now, opts.label ?? null, existing.id);
    } else if (opts.label && opts.label !== existing.label) {
      await db.run('UPDATE models SET label = ? WHERE id = ?', opts.label, existing.id);
    }
    return existing.id;
  }
  const id = newId('m', 8);
  await db.run(
    `INSERT INTO models (id, owner_id, provider_id, model_id, label, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, provider_id, model_id) DO UPDATE SET last_used_at = COALESCE(excluded.last_used_at, models.last_used_at)`,
    id,
    ownerId,
    providerId,
    modelId,
    opts.label ?? null,
    opts.touch ? now : null,
    now,
  );
  const row = await db.first<ModelRow>('SELECT id FROM models WHERE owner_id = ? AND provider_id = ? AND model_id = ?', ownerId, providerId, modelId);
  return row?.id ?? id;
}

/* -------------------------------------------------------------------- agents */

export async function listAgents(db: Db, ownerId: string): Promise<AgentRow[]> {
  return db.all<AgentRow>(
    `SELECT * FROM agents WHERE owner_id IN ('*', ?) ORDER BY CASE id WHEN 'general' THEN 0 WHEN 'coding' THEN 1 WHEN 'research' THEN 2 WHEN 'debug' THEN 3 WHEN 'github' THEN 4 ELSE 9 END`,
    ownerId,
  );
}

export async function getAgent(db: Db, ownerId: string, id: string): Promise<AgentRow | null> {
  return db.first<AgentRow>(`SELECT * FROM agents WHERE id = ? AND owner_id IN ('*', ?)`, id, ownerId);
}

export type AgentPatch = Partial<{
  system_prompt: string;
  tools: string;
  skills: string;
  provider_id: string | null;
  model_id: string | null;
  temperature: number | null;
  max_tokens: number | null;
}>;

export async function updateAgent(db: Db, id: string, patch: AgentPatch): Promise<void> {
  const keys = Object.keys(patch) as Array<keyof AgentPatch>;
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch[k] === undefined ? null : patch[k]));
  await db.run(`UPDATE agents SET ${sets}, updated_at = ? WHERE id = ? AND owner_id = '*'`, ...values, nowIso(), id);
}

export function agentTools(agent: AgentRow): string[] {
  return parseJson<string[]>(agent.tools, []);
}

export function agentSkills(agent: AgentRow): string[] | '*' {
  const parsed = parseJson<string[] | '*'>(agent.skills, []);
  return parsed === '*' ? '*' : Array.isArray(parsed) ? parsed : [];
}

/* ------------------------------------------------------------------ sessions */

export async function getSession(db: Db, ownerId: string, id: string): Promise<SessionRow | null> {
  return db.first<SessionRow>('SELECT * FROM sessions WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function listSessions(db: Db, ownerId: string, limit = 10): Promise<SessionRow[]> {
  return db.all<SessionRow>(
    'SELECT * FROM sessions WHERE owner_id = ? AND archived = 0 ORDER BY updated_at DESC LIMIT ?',
    ownerId,
    limit,
  );
}

export async function createSession(
  db: Db,
  ownerId: string,
  input: { title: string; agent_id: string; project_id?: string | null; provider_id?: string | null; model_id?: string | null },
): Promise<SessionRow> {
  const id = newId('s', 9);
  const now = nowIso();
  await db.run(
    `INSERT INTO sessions (id, owner_id, title, agent_id, provider_id, model_id, project_id, active_skills, summary_upto, message_count, archived, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, 0, ?, ?)`,
    id,
    ownerId,
    input.title,
    input.agent_id,
    input.provider_id ?? null,
    input.model_id ?? null,
    input.project_id ?? null,
    now,
    now,
  );
  return {
    id,
    owner_id: ownerId,
    title: input.title,
    agent_id: input.agent_id,
    provider_id: input.provider_id ?? null,
    model_id: input.model_id ?? null,
    project_id: input.project_id ?? null,
    active_skills: '[]',
    summary: null,
    summary_upto: 0,
    message_count: 0,
    archived: 0,
    created_at: now,
    updated_at: now,
  };
}

export type SessionPatch = Partial<{
  title: string;
  agent_id: string;
  provider_id: string | null;
  model_id: string | null;
  project_id: string | null;
  active_skills: string;
  summary: string | null;
  summary_upto: number;
  archived: number;
}>;

export async function updateSession(db: Db, ownerId: string, id: string, patch: SessionPatch): Promise<void> {
  const keys = Object.keys(patch) as Array<keyof SessionPatch>;
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch[k] === undefined ? null : patch[k]));
  await db.run(`UPDATE sessions SET ${sets}, updated_at = ? WHERE owner_id = ? AND id = ?`, ...values, nowIso(), ownerId, id);
}

export async function setActiveSession(db: Db, ownerId: string, sessionId: string | null): Promise<void> {
  await updateSettings(db, ownerId, { active_session_id: sessionId });
}

/* ------------------------------------------------------------------ messages */

export type NewMessage = {
  id?: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCallRecord[] | null;
  toolCallId?: string | null;
  toolName?: string | null;
  isError?: boolean;
  runId?: string | null;
};

/** Builds prepared INSERT statements for messages with explicit sequence numbers. */
export function messageInsertStatements(
  db: Db,
  ownerId: string,
  sessionId: string,
  startSeq: number,
  messages: NewMessage[],
): D1PreparedStatement[] {
  const now = nowIso();
  return messages.map((m, i) =>
    db.stmt(
      `INSERT INTO messages (id, session_id, owner_id, seq, role, content, tool_calls, tool_call_id, tool_name, is_error, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      m.id ?? newId('msg', 12),
      sessionId,
      ownerId,
      startSeq + i,
      m.role,
      m.content,
      m.toolCalls && m.toolCalls.length ? JSON.stringify(m.toolCalls) : null,
      m.toolCallId ?? null,
      m.toolName ?? null,
      m.isError ? 1 : 0,
      m.runId ?? null,
      now,
    ),
  );
}

/** Appends messages and bumps the session's message_count in one batch (1 D1 query). */
export async function appendMessages(
  db: Db,
  ownerId: string,
  session: { id: string; message_count: number },
  messages: NewMessage[],
): Promise<number> {
  if (!messages.length) return session.message_count;
  const startSeq = session.message_count + 1;
  const now = nowIso();
  const statements = messageInsertStatements(db, ownerId, session.id, startSeq, messages);
  statements.push(
    db.stmt('UPDATE sessions SET message_count = message_count + ?, updated_at = ? WHERE id = ?', messages.length, now, session.id),
  );
  await db.batch(statements);
  return session.message_count + messages.length;
}

export async function getMessagesAfter(db: Db, sessionId: string, afterSeq: number, limit: number): Promise<MessageRow[]> {
  const rows = await db.all<MessageRow>(
    'SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?',
    sessionId,
    afterSeq,
    limit,
  );
  return rows.reverse();
}

export async function getRecentMessages(db: Db, sessionId: string, limit: number): Promise<MessageRow[]> {
  const rows = await db.all<MessageRow>(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?',
    sessionId,
    limit,
  );
  return rows.reverse();
}

/* ---------------------------------------------------------------------- runs */

export async function getRun(db: Db, runId: string): Promise<RunRow | null> {
  return db.first<RunRow>('SELECT * FROM runs WHERE id = ?', runId);
}

export async function getActiveRunForSession(db: Db, sessionId: string): Promise<RunRow | null> {
  return db.first<RunRow>(
    `SELECT * FROM runs WHERE session_id = ? AND status IN ('queued', 'running', 'waiting_approval') ORDER BY created_at DESC LIMIT 1`,
    sessionId,
  );
}

export async function listActiveRunsForOwner(db: Db, ownerId: string): Promise<RunRow[]> {
  return db.all<RunRow>(
    `SELECT * FROM runs WHERE owner_id = ? AND status IN ('queued', 'running', 'waiting_approval') ORDER BY created_at DESC LIMIT 10`,
    ownerId,
  );
}

export async function listResumableRuns(db: Db, nowMs: number, limit = 4): Promise<RunRow[]> {
  return db.all<RunRow>(
    `SELECT * FROM runs
     WHERE (status = 'queued' AND resume_at <= ?)
        OR (cancel_requested = 1 AND status IN ('running', 'waiting_approval') AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until < ?))
        OR (status = 'running' AND (lease_until IS NULL OR lease_until < ?))
        OR (status = 'waiting_approval' AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.run_id = runs.id AND a.status = 'pending'))
     ORDER BY created_at ASC LIMIT ?`,
    nowMs,
    nowMs,
    nowMs,
    limit,
  );
}

export type NewRun = {
  id: string;
  owner_id: string;
  session_id: string;
  chat_id: string;
  agent_id: string;
  provider_id: string | null;
  model_id: string | null;
  project_id: string | null;
  language: Language;
  max_steps: number;
};

/**
 * Creates a run plus its initial user message in a single batch (1 D1 query).
 * Bumps the session's message_count and updated_at.
 */
export async function createRunWithUserMessage(
  db: Db,
  run: NewRun,
  session: { id: string; message_count: number; title?: string },
  userText: string,
  newTitle?: string,
  attachments: AttachmentInput[] = [],
): Promise<{ run: RunRow; nextMessageCount: number }> {
  const now = nowIso();
  const userMsgId = newId('msg', 12);
  const statements: D1PreparedStatement[] = [
    db.stmt(
      `INSERT INTO runs (id, owner_id, session_id, chat_id, status, agent_id, provider_id, model_id, project_id, language, max_steps, state_json, resume_at, cancel_requested, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, '{}', 0, 0, ?, ?)`,
      run.id,
      run.owner_id,
      run.session_id,
      run.chat_id,
      run.agent_id,
      run.provider_id,
      run.model_id,
      run.project_id,
      run.language,
      run.max_steps,
      now,
      now,
    ),
    ...messageInsertStatements(db, run.owner_id, run.session_id, session.message_count + 1, [
      { id: userMsgId, role: 'user', content: userText, runId: run.id },
    ]),
    ...attachmentInsertStatements(db, userMsgId, attachments),
    db.stmt('UPDATE sessions SET message_count = message_count + 1, updated_at = ? WHERE id = ?', now, run.session_id),
  ];
  if (newTitle) {
    statements.push(db.stmt('UPDATE sessions SET title = ? WHERE id = ?', newTitle, run.session_id));
  }
  await db.batch(statements);
  const created = await getRun(db, run.id);
  if (!created) throw new Error('Failed to create run.');
  return { run: created, nextMessageCount: session.message_count + 1 };
}

export type RunPatch = Partial<{
  status: RunRow['status'];
  provider_id: string | null;
  model_id: string | null;
  project_id: string | null;
  step_count: number;
  plan: string | null;
  state_json: string;
  error: string | null;
  lease_owner: string | null;
  lease_until: number | null;
  resume_at: number;
  progress_message_id: number | null;
  progress_text: string | null;
  last_progress_at: number | null;
  cancel_requested: number;
  result_text: string | null;
  finished_at: string | null;
}>;

export function runUpdateStatement(db: Db, runId: string, patch: RunPatch): D1PreparedStatement {
  const keys = Object.keys(patch) as Array<keyof RunPatch>;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch[k] === undefined ? null : patch[k]));
  return db.stmt(`UPDATE runs SET ${sets}, updated_at = ? WHERE id = ?`, ...values, nowIso(), runId);
}

export async function updateRun(db: Db, runId: string, patch: RunPatch): Promise<void> {
  await runUpdateStatement(db, runId, patch).run();
}

/**
 * Attempts to take the run lease. Returns true if this invocation now owns the run.
 * Acquirable: queued runs, runs whose lease expired, runs requested to cancel, and
 * waiting_approval runs that have no pending approvals left (orphan recovery).
 */
export async function acquireRunLease(db: Db, runId: string, token: string, nowMs: number, leaseMs: number): Promise<boolean> {
  const result = await db.run(
    `UPDATE runs SET status = 'running', lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id = ?
       AND (status = 'queued'
         OR (cancel_requested = 1 AND status IN ('running', 'waiting_approval') AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until < ?))
         OR (status = 'running' AND (lease_until IS NULL OR lease_until < ?))
         OR (status = 'waiting_approval' AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.run_id = runs.id AND a.status = 'pending')))`,
    token,
    nowMs + leaseMs,
    nowIso(),
    runId,
    nowMs,
    nowMs,
  );
  return changesOf(result) > 0;
}

/** Releases the lease only if this invocation still owns it, optionally applying extra run columns atomically. */
export async function releaseRunLease(db: Db, runId: string, token: string, patch: RunPatch = {}): Promise<void> {
  const rest: RunPatch = { ...patch };
  delete rest.lease_owner;
  delete rest.lease_until;
  const keys = Object.keys(rest) as Array<keyof RunPatch>;
  const sets = ['lease_owner = NULL', 'lease_until = NULL', ...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
  const values = keys.map((k) => (rest[k] === undefined ? null : rest[k]));
  await db.run(`UPDATE runs SET ${sets} WHERE id = ? AND lease_owner = ?`, ...values, nowIso(), runId, token);
}

export function runStateOf(run: RunRow): RunState {
  return parseJson<RunState>(run.state_json, {});
}

/* ----------------------------------------------------------------- approvals */

export async function getApproval(db: Db, id: string): Promise<ApprovalRow | null> {
  return db.first<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id);
}

export async function getApprovalForCall(db: Db, runId: string, toolCallId: string): Promise<ApprovalRow | null> {
  return db.first<ApprovalRow>('SELECT * FROM approvals WHERE run_id = ? AND tool_call_id = ?', runId, toolCallId);
}

export type NewApproval = {
  id: string;
  run_id: string;
  tool_call_id: string;
  tool_name: string;
  args_json: string;
  summary: string;
  preview: string | null;
};

export async function createApproval(db: Db, input: NewApproval): Promise<void> {
  await db.run(
    `INSERT INTO approvals (id, run_id, tool_call_id, tool_name, args_json, summary, preview, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    input.id,
    input.run_id,
    input.tool_call_id,
    input.tool_name,
    input.args_json,
    input.summary,
    input.preview,
    nowIso(),
  );
}

export async function listApprovalsForRun(db: Db, runId: string): Promise<ApprovalRow[]> {
  return db.all<ApprovalRow>('SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at ASC', runId);
}

/** Expires every still-pending approval of a run (used on cancellation). Returns how many were expired. */
export async function expirePendingApprovals(db: Db, runId: string): Promise<number> {
  const result = await db.run(
    `UPDATE approvals SET status = 'expired', decided_at = ? WHERE run_id = ? AND status = 'pending'`,
    nowIso(),
    runId,
  );
  return changesOf(result);
}

/** Marks a pending approval approved/denied. Returns false if it was already decided. */
export async function decideApproval(db: Db, id: string, decision: 'approved' | 'denied'): Promise<boolean> {
  const result = await db.run(
    `UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
    decision,
    nowIso(),
    id,
  );
  return changesOf(result) > 0;
}

/* ------------------------------------------------------------------- secrets */

export async function setSecret(db: Db, ownerId: string, name: string, valueEnc: string): Promise<void> {
  await db.run(
    `INSERT INTO secrets (owner_id, name, value_enc, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(owner_id, name) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
    ownerId,
    name,
    valueEnc,
    nowIso(),
  );
}

export async function getSecret(db: Db, ownerId: string, name: string): Promise<string | null> {
  const row = await db.first<{ value_enc: string }>('SELECT value_enc FROM secrets WHERE owner_id = ? AND name = ?', ownerId, name);
  return row?.value_enc ?? null;
}

export async function deleteSecret(db: Db, ownerId: string, name: string): Promise<void> {
  await db.run('DELETE FROM secrets WHERE owner_id = ? AND name = ?', ownerId, name);
}

/* ------------------------------------------------------------------ projects */

export async function getProject(db: Db, ownerId: string, id: string): Promise<import('./types.js').ProjectRow | null> {
  return db.first<import('./types.js').ProjectRow>('SELECT * FROM projects WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function listProjects(db: Db, ownerId: string): Promise<import('./types.js').ProjectRow[]> {
  return db.all<import('./types.js').ProjectRow>('SELECT * FROM projects WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 25', ownerId);
}

/* ---------------------------------------------------------------------- meta */

export async function getMeta(db: Db, key: string): Promise<string | null> {
  const row = await db.first<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
  return row?.value ?? null;
}

export async function setMeta(db: Db, key: string, value: string): Promise<void> {
  await db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}
