import type { Budget } from '../core/budget.js';
import { Db, nowIso, parseJson } from '../core/db.js';
import type { SecretBox } from '../core/crypto.js';
import { safeErrorText } from '../core/redact.js';
import { slugify } from '../core/text.js';
import { validatePublicUrl, UrlError } from '../core/http.js';
import type { McpServerRow, McpToolCache } from '../db/types.js';
import { McpHttpClient, McpError } from './client.js';

/** Persistent MCP server registry stored in D1. Headers (tokens) are encrypted with SecretBox. */

export const MAX_MCP_SERVERS = 8;
export const MAX_MCP_HEADERS = 12;

export class McpServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpServerError';
  }
}

export function validateMcpServerUrl(raw: string): string {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 500) throw new McpServerError('MCP server URL must be 1-500 characters.');
  let url: URL;
  try {
    url = validatePublicUrl(text);
  } catch (error) {
    throw new McpServerError(error instanceof UrlError ? error.message : 'Invalid MCP server URL.');
  }
  if (url.protocol !== 'https:') throw new McpServerError('MCP server URL must use https://.');
  return url.href;
}

const MCP_FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'accept-encoding', 'x-forwarded-for', 'x-forwarded-host']);

/** Parses optional "Name: Value" header lines for an MCP server. Authorization and API-key headers are allowed. */
export function validateMcpHeaders(input: string | null | undefined): { headers: Record<string, string>; error?: string } {
  const headers: Record<string, string> = {};
  const text = String(input ?? '').trim();
  if (!text) return { headers };
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > MAX_MCP_HEADERS) return { headers, error: `Too many headers (max ${MAX_MCP_HEADERS}).` };
  let total = 0;
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) return { headers, error: `Invalid header line (expected "Name: Value"): ${line.slice(0, 40)}` };
    const rawName = line.slice(0, idx).trim();
    const name = rawName.toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name)) return { headers, error: `Invalid header name: ${rawName.slice(0, 30)}` };
    if (MCP_FORBIDDEN_HEADERS.has(name)) return { headers, error: `Header "${name}" is not allowed.` };
    if (name === 'content-type' || name === 'accept' || name === 'mcp-session-id' || name === 'mcp-protocol-version') {
      return { headers, error: `Header "${name}" is managed by BAGUETTE and cannot be overridden.` };
    }
    if (/[\r\n\u0000]/.test(value)) return { headers, error: `Header "${name}" contains invalid characters.` };
    if (value.length > 2000) return { headers, error: `Header "${name}" is too long.` };
    total += name.length + value.length;
    if (total > 5000) return { headers, error: 'Headers are too large.' };
    headers[rawName] = value;
  }
  return { headers };
}

export async function listMcpServers(db: Db, ownerId: string): Promise<McpServerRow[]> {
  return db.all<McpServerRow>('SELECT * FROM mcp_servers WHERE owner_id = ? ORDER BY name COLLATE NOCASE ASC', ownerId);
}

export async function listEnabledMcpServers(db: Db, ownerId: string): Promise<McpServerRow[]> {
  return db.all<McpServerRow>('SELECT * FROM mcp_servers WHERE owner_id = ? AND enabled = 1 ORDER BY name COLLATE NOCASE ASC', ownerId);
}

export async function getMcpServer(db: Db, ownerId: string, query: string): Promise<McpServerRow | null> {
  const q = String(query ?? '').trim();
  if (!q) return null;
  const byId = await db.first<McpServerRow>('SELECT * FROM mcp_servers WHERE owner_id = ? AND id = ?', ownerId, q);
  if (byId) return byId;
  const all = await listMcpServers(db, ownerId);
  const lower = q.toLowerCase();
  return all.find((s) => s.name.toLowerCase() === lower) ?? all.find((s) => s.name.toLowerCase().includes(lower)) ?? null;
}

export function parseMcpTools(row: Pick<McpServerRow, 'tools_json'>): McpToolCache[] {
  const parsed = parseJson<unknown>(row.tools_json, []);
  if (!Array.isArray(parsed)) return [];
  const out: McpToolCache[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.name !== 'string' || !t.name) continue;
    out.push({
      name: t.name.slice(0, 100),
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema: t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema) ? (t.inputSchema as Record<string, unknown>) : { type: 'object', properties: {} },
    });
  }
  return out;
}

export async function createMcpServer(args: {
  db: Db;
  ownerId: string;
  name: string;
  url: string;
  headers?: Record<string, string> | null;
  box: SecretBox;
}): Promise<McpServerRow> {
  const name = String(args.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 40) throw new McpServerError('MCP server name must be 2-40 characters.');
  const url = validateMcpServerUrl(args.url);
  const existing = await listMcpServers(args.db, args.ownerId);
  if (existing.length >= MAX_MCP_SERVERS) throw new McpServerError(`MCP server limit reached (${MAX_MCP_SERVERS}). Remove one first.`);
  if (existing.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new McpServerError(`An MCP server named "${name}" already exists.`);
  const base = slugify(name, 24) || 'server';
  let id = `mcp_${base}`;
  let n = 2;
  while (existing.some((s) => s.id === id)) id = `mcp_${base.slice(0, 20)}_${n++}`;
  const headers = args.headers && Object.keys(args.headers).length ? args.headers : null;
  const headersEnc = headers ? await args.box.seal(JSON.stringify(headers)) : null;
  const now = nowIso();
  await args.db.run(
    `INSERT INTO mcp_servers (id, owner_id, name, url, headers_enc, enabled, tools_json, last_status, last_error, last_checked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, '[]', NULL, NULL, NULL, ?, ?)`,
    id,
    args.ownerId,
    name,
    url,
    headersEnc,
    now,
    now,
  );
  return {
    id,
    owner_id: args.ownerId,
    name,
    url,
    headers_enc: headersEnc,
    enabled: 1,
    tools_json: '[]',
    last_status: null,
    last_error: null,
    last_checked_at: null,
    created_at: now,
    updated_at: now,
  };
}

export async function deleteMcpServer(db: Db, ownerId: string, id: string): Promise<boolean> {
  const res = await db.run('DELETE FROM mcp_servers WHERE owner_id = ? AND id = ?', ownerId, id);
  return (res.meta.changes ?? 0) > 0;
}

export async function setMcpServerEnabled(db: Db, ownerId: string, id: string, enabled: boolean): Promise<boolean> {
  const res = await db.run('UPDATE mcp_servers SET enabled = ?, updated_at = ? WHERE owner_id = ? AND id = ?', enabled ? 1 : 0, nowIso(), ownerId, id);
  return (res.meta.changes ?? 0) > 0;
}

export async function mcpHeadersOf(row: McpServerRow, box: SecretBox): Promise<Record<string, string>> {
  if (!row.headers_enc) return {};
  const raw = await box.open(row.headers_enc);
  if (!raw) return {};
  const parsed = parseJson<unknown>(raw, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

export function mcpClientFor(row: McpServerRow, headers: Record<string, string>, budget: Budget | null): McpHttpClient {
  return new McpHttpClient({ url: row.url, headers, budget });
}

/** Fetches tools/list from an MCP server and caches the result in D1. */
export async function refreshMcpServer(args: {
  db: Db;
  ownerId: string;
  server: McpServerRow;
  budget: Budget | null;
  box: SecretBox;
}): Promise<{ tools: McpToolCache[] }> {
  const { db, ownerId, server, budget, box } = args;
  const headers = await mcpHeadersOf(server, box);
  const secrets = Object.values(headers);
  try {
    const client = mcpClientFor(server, headers, budget);
    const tools = await client.listTools();
    const now = nowIso();
    await db.run(
      'UPDATE mcp_servers SET tools_json = ?, last_status = ?, last_error = NULL, last_checked_at = ?, updated_at = ? WHERE owner_id = ? AND id = ?',
      JSON.stringify(tools),
      'ok',
      now,
      now,
      ownerId,
      server.id,
    );
    return { tools };
  } catch (error) {
    const message = safeErrorText(error, secrets, 300);
    try {
      await db.run(
        'UPDATE mcp_servers SET last_status = ?, last_error = ?, last_checked_at = ?, updated_at = ? WHERE owner_id = ? AND id = ?',
        'error',
        message,
        nowIso(),
        nowIso(),
        ownerId,
        server.id,
      );
    } catch {
      /* status update is best-effort */
    }
    if (error instanceof McpError) throw error;
    if (error instanceof McpServerError) throw error;
    throw new McpError(message);
  }
}

export async function callMcpTool(args: {
  server: McpServerRow;
  tool: string;
  toolArgs: Record<string, unknown>;
  budget: Budget | null;
  box: SecretBox;
}): Promise<{ text: string; isError: boolean }> {
  const { server, tool, toolArgs, budget, box } = args;
  const headers = await mcpHeadersOf(server, box);
  const client = mcpClientFor(server, headers, budget);
  try {
    const result = await client.callTool(tool, toolArgs);
    return { text: result.text, isError: result.isError };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw new McpError(safeErrorText(error, Object.values(headers), 300));
  }
}

export { McpHttpClient, McpError };
