import { Db, newId, nowIso } from '../core/db.js';
import { tokenize } from '../core/text.js';
import type { MemoryKind, MemoryRow, MemoryScope } from '../db/types.js';

export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
}

const KINDS: MemoryKind[] = ['fact', 'preference', 'decision', 'note', 'summary'];
const SCOPES: MemoryScope[] = ['global', 'project', 'session'];

export type SaveMemoryInput = {
  content: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  projectId?: string | null;
  sessionId?: string | null;
  tags?: string;
  importance?: number;
  source?: string;
};

export function buildSearchText(content: string, tags = ''): string {
  const tokens = Array.from(new Set(tokenize(`${content} ${tags}`)));
  return tokens.join(' ').slice(0, 4000);
}

/** Saves a long-term memory. Identical content in the same scope is de-duplicated. */
export async function saveMemory(
  db: Db,
  ownerId: string,
  input: SaveMemoryInput,
): Promise<{ id: string; deduped: boolean }> {
  const content = String(input.content ?? '').trim();
  if (!content) throw new MemoryError('Memory content is required.');
  if (content.length > 2000) throw new MemoryError('Memory content is too long (max 2000 characters).');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content)) throw new MemoryError('Memory content contains control characters.');
  const kind: MemoryKind = input.kind && KINDS.includes(input.kind) ? input.kind : 'fact';
  const scope: MemoryScope = input.scope && SCOPES.includes(input.scope) ? input.scope : 'global';
  if (scope === 'project' && !input.projectId) throw new MemoryError('Project-scoped memories need an active project.');
  if (scope === 'session' && !input.sessionId) throw new MemoryError('Session-scoped memories need an active session.');
  const tags = (input.tags ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  const importance = Math.min(5, Math.max(1, Math.round(input.importance ?? (kind === 'preference' ? 5 : 3))));
  const existing = await db.first<{ id: string }>(
    'SELECT id FROM memories WHERE owner_id = ? AND scope = ? AND content = ? LIMIT 1',
    ownerId,
    scope,
    content,
  );
  if (existing) return { id: existing.id, deduped: true };
  const id = newId('mem', 10);
  const now = nowIso();
  await db.run(
    `INSERT INTO memories (id, owner_id, scope, project_id, session_id, kind, content, tags, search_text, importance, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    ownerId,
    scope,
    scope === 'project' ? input.projectId! : scope === 'session' ? input.projectId ?? null : null,
    scope === 'session' ? input.sessionId! : null,
    kind,
    content,
    tags,
    buildSearchText(content, tags),
    importance,
    input.source ?? 'agent',
    now,
    now,
  );
  return { id, deduped: false };
}

export type ScoredMemory = MemoryRow & { score: number };

/** Lightweight SQL + token-overlap ranking (no vector database required). */
export function rankMemories(rows: MemoryRow[], query: string, limit: number, nowMs = Date.now()): ScoredMemory[] {
  const qTokens = Array.from(new Set(tokenize(query)));
  const qSet = new Set(qTokens);
  const scored: ScoredMemory[] = [];
  for (const row of rows) {
    const rowTokens = new Set(row.search_text.split(' ').filter(Boolean));
    let overlap = 0;
    for (const token of qSet) {
      if (rowTokens.has(token)) overlap++;
      else if (token.length >= 5) {
        for (const rt of rowTokens) {
          if (rt.length >= 4 && (rt.startsWith(token) || token.startsWith(rt))) {
            overlap += 0.5;
            break;
          }
        }
      }
    }
    const isPreference = row.kind === 'preference';
    if (qSet.size > 0 && overlap === 0 && !isPreference) continue;
    const updatedMs = Date.parse(row.updated_at) || nowMs;
    const ageDays = Math.max(0, (nowMs - updatedMs) / 86_400_000);
    const recency = ageDays < 7 ? 2 : ageDays < 30 ? 1 : ageDays < 180 ? 0.4 : 0;
    const kindBonus = isPreference ? 0.8 : row.kind === 'decision' ? 0.4 : row.kind === 'summary' ? 0.3 : 0;
    const score = overlap * 3 + row.importance * 0.35 + recency + kindBonus;
    scored.push({ ...row, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.updated_at > a.updated_at ? 1 : -1));
  return scored.slice(0, Math.min(Math.max(limit, 1), 30));
}

function scopeWhere(projectId?: string | null, sessionId?: string | null): { clause: string; params: string[] } {
  const parts = ['scope = \'global\''];
  const params: string[] = [];
  if (projectId) {
    parts.push('(scope = \'project\' AND project_id = ?)');
    params.push(projectId);
  }
  if (sessionId) {
    parts.push('(scope = \'session\' AND session_id = ?)');
    params.push(sessionId);
  }
  return { clause: `(${parts.join(' OR ')})`, params };
}

/** Candidate retrieval for search (1 D1 query). */
export async function searchMemories(
  db: Db,
  ownerId: string,
  query: string,
  opts: { projectId?: string | null; sessionId?: string | null; limit?: number; includePreferences?: boolean } = {},
): Promise<ScoredMemory[]> {
  const scope = scopeWhere(opts.projectId, opts.sessionId);
  const rows = await db.all<MemoryRow>(
    `SELECT * FROM memories WHERE owner_id = ? AND ${scope.clause} ORDER BY updated_at DESC LIMIT 200`,
    ownerId,
    ...scope.params,
  );
  const ranked = rankMemories(rows, query, opts.limit ?? 8);
  if (opts.includePreferences) {
    const prefRows = await db.all<MemoryRow>(
      `SELECT * FROM memories WHERE owner_id = ? AND kind = 'preference' ORDER BY updated_at DESC LIMIT 6`,
      ownerId,
    );
    const seen = new Set(ranked.map((r) => r.id));
    for (const pref of rankMemories(prefRows, query, 6)) {
      if (!seen.has(pref.id)) {
        ranked.unshift(pref);
        seen.add(pref.id);
      }
    }
  }
  return ranked.slice(0, opts.limit ?? 8);
}

/**
 * Context retrieval in ONE D1 query: runs preferences and scoped candidates
 * as a batch, then ranks in JS.
 */
export async function retrieveMemoriesForContext(
  db: Db,
  ownerId: string,
  opts: { projectId?: string | null; sessionId?: string | null; query: string; limit?: number },
): Promise<ScoredMemory[]> {
  const scope = scopeWhere(opts.projectId, opts.sessionId);
  const [prefResult, candResult] = await db.batch<MemoryRow>([
    db.stmt(`SELECT * FROM memories WHERE owner_id = ? AND kind = 'preference' ORDER BY updated_at DESC LIMIT 8`, ownerId),
    db.stmt(
      `SELECT * FROM memories WHERE owner_id = ? AND ${scope.clause} ORDER BY updated_at DESC LIMIT 120`,
      ownerId,
      ...scope.params,
    ),
  ]);
  const prefRows = prefResult?.results ?? [];
  const candRows = candResult?.results ?? [];
  const limit = opts.limit ?? 8;
  const ranked = rankMemories(candRows, opts.query, limit);
  const seen = new Set(ranked.map((r) => r.id));
  for (const pref of rankMemories(prefRows, opts.query, 5)) {
    if (!seen.has(pref.id)) {
      ranked.unshift(pref);
      seen.add(pref.id);
    }
  }
  return ranked.slice(0, limit);
}

export async function listMemories(db: Db, ownerId: string, limit = 12): Promise<MemoryRow[]> {
  return db.all<MemoryRow>('SELECT * FROM memories WHERE owner_id = ? ORDER BY updated_at DESC LIMIT ?', ownerId, Math.min(Math.max(1, limit), 50));
}

export async function getMemory(db: Db, ownerId: string, id: string): Promise<MemoryRow | null> {
  return db.first<MemoryRow>('SELECT * FROM memories WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function deleteMemory(db: Db, ownerId: string, id: string): Promise<boolean> {
  const res = await db.run('DELETE FROM memories WHERE owner_id = ? AND id = ?', ownerId, id);
  return (res.meta.changes ?? 0) > 0;
}

export async function clearMemories(db: Db, ownerId: string): Promise<number> {
  const res = await db.run('DELETE FROM memories WHERE owner_id = ?', ownerId);
  return res.meta.changes ?? 0;
}

export async function countMemories(db: Db, ownerId: string): Promise<number> {
  const row = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE owner_id = ?', ownerId);
  return Number(row?.n ?? 0);
}
