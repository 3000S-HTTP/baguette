import type { Budget } from '../core/budget.js';
import { redact } from '../core/redact.js';
import type { McpToolCache } from '../db/types.js';

/**
 * Minimal MCP Streamable HTTP client (JSON-RPC 2.0 over POST, optional SSE responses).
 * Each HTTP request spends one subrequest from the invocation Budget.
 * A fresh initialize → notifications/initialized handshake is performed per client
 * instance because Workers invocations do not share long-lived sessions.
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_CLIENT_INFO = { name: 'baguette', version: '1.0.0' };

export class McpError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'McpError';
  }
}

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

export type McpCallResult = {
  text: string;
  isError: boolean;
  raw?: unknown;
};

export type McpClientOptions = {
  url: string;
  headers?: Record<string, string>;
  budget: Budget | null;
  timeoutMs?: number;
  maxPages?: number;
};

function parseSseJson(text: string, requestId: number | undefined): JsonRpcResponse | null {
  // Server-Sent Events: events are separated by blank lines; data lines may span multiple lines.
  const events = text.replace(/\r\n/g, '\n').split('\n\n');
  let lastWithResult: JsonRpcResponse | null = null;
  for (const event of events) {
    const dataLines: string[] = [];
    for (const line of event.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse | JsonRpcResponse[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const msg of list) {
        if (!msg || typeof msg !== 'object') continue;
        if (requestId !== undefined && msg.id === requestId) return msg;
        if (msg.result !== undefined || msg.error !== undefined) lastWithResult = msg;
      }
    } catch {
      /* ignore non-JSON SSE events (keep-alives, comments) */
    }
  }
  return lastWithResult;
}

export class McpHttpClient {
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private nextId = 1;
  private initialized = false;
  private readonly timeoutMs: number;
  private readonly maxPages: number;
  private readonly secrets: string[];

  constructor(private readonly opts: McpClientOptions) {
    this.timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 15_000, 2000), 25_000);
    this.maxPages = Math.min(Math.max(opts.maxPages ?? 4, 1), 8);
    this.secrets = Object.values(opts.headers ?? {});
  }

  private clean(text: string): string {
    return redact(text, this.secrets).replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = {
      ...(this.opts.headers ?? {}),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.protocolVersion) out['MCP-Protocol-Version'] = this.protocolVersion;
    if (this.sessionId) out['Mcp-Session-Id'] = this.sessionId;
    return out;
  }

  private async send(payload: Record<string, unknown>, expectResponse: boolean): Promise<{ message: JsonRpcResponse | null; status: number }> {
    this.opts.budget?.spend(1, 'mcp.request');
    let response: Response;
    try {
      response = await fetch(this.opts.url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new McpError(
        aborted ? 'MCP server did not respond in time.' : `Could not reach MCP server: ${this.clean(error instanceof Error ? error.message : 'network error')}`,
        null,
      );
    }
    const sid = response.headers.get('mcp-session-id');
    if (sid && sid.length <= 200) this.sessionId = sid;
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    let raw = '';
    try {
      raw = await response.text();
    } catch {
      throw new McpError('MCP server closed the connection while responding.', response.status);
    }
    if (!response.ok) {
      // A 404 after initialize means the session expired/was not found; surface status so callers can retry.
      throw new McpError(`MCP server returned HTTP ${response.status}${raw ? `: ${this.clean(raw)}` : ''}.`, response.status);
    }
    if (!expectResponse) return { message: null, status: response.status };
    if (response.status === 202 || response.status === 204 || !raw.trim()) {
      throw new McpError('MCP server returned an empty response where a JSON-RPC result was expected.', response.status);
    }
    let message: JsonRpcResponse | null = null;
    if (contentType.includes('text/event-stream')) {
      message = parseSseJson(raw, payload.id as number | undefined);
    } else {
      try {
        const parsed = JSON.parse(raw) as JsonRpcResponse | JsonRpcResponse[];
        const list = Array.isArray(parsed) ? parsed : [parsed];
        message = list.find((m) => m && m.id === payload.id) ?? list.find((m) => m && (m.result !== undefined || m.error !== undefined)) ?? null;
      } catch {
        throw new McpError('MCP server returned invalid JSON.');
      }
    }
    if (!message) throw new McpError('MCP server response did not contain a JSON-RPC answer.');
    if (message.error) {
      const msg = typeof message.error.message === 'string' ? message.error.message : 'unknown error';
      throw new McpError(`MCP server error${typeof message.error.code === 'number' ? ` (${message.error.code})` : ''}: ${this.clean(msg)}`);
    }
    return { message, status: response.status };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const { message } = await this.send(
      {
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: MCP_CLIENT_INFO },
      },
      true,
    );
    const result = (message?.result ?? {}) as Record<string, unknown>;
    if (typeof result.protocolVersion === 'string' && result.protocolVersion) this.protocolVersion = result.protocolVersion;
    else this.protocolVersion = MCP_PROTOCOL_VERSION;
    // Notification: no id, no response expected. Tolerate servers that reject it so tools/list can still be tried.
    try {
      await this.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
    } catch (error) {
      if (error instanceof McpError && error.status === null) throw error;
    }
    this.initialized = true;
  }

  async listTools(): Promise<McpToolCache[]> {
    await this.initialize();
    const tools: McpToolCache[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const params: Record<string, unknown> = {};
      if (cursor) params.cursor = cursor;
      const { message } = await this.send({ jsonrpc: '2.0', id: this.nextId++, method: 'tools/list', params }, true);
      const result = (message?.result ?? {}) as Record<string, unknown>;
      const rawTools = Array.isArray(result.tools) ? result.tools : [];
      for (const raw of rawTools) {
        if (!raw || typeof raw !== 'object') continue;
        const t = raw as Record<string, unknown>;
        const name = typeof t.name === 'string' ? t.name.trim() : '';
        if (!name || name.length > 100 || seen.has(name)) continue;
        seen.add(name);
        const schema = t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
          ? (t.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {} };
        tools.push({
          name,
          description: typeof t.description === 'string' ? t.description.replace(/\s+/g, ' ').trim().slice(0, 1000) : '',
          inputSchema: schema,
        });
        if (tools.length >= 80) return tools;
      }
      const next = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : '';
      if (!next || next === cursor) break;
      cursor = next;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.initialize();
    const { message } = await this.send(
      { jsonrpc: '2.0', id: this.nextId++, method: 'tools/call', params: { name, arguments: args } },
      true,
    );
    const result = (message?.result ?? {}) as Record<string, unknown>;
    const isError = result.isError === true;
    const parts: string[] = [];
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        else if (block.type === 'image') parts.push(`[image content: ${typeof block.mimeType === 'string' ? block.mimeType : 'image'}]`);
        else if (block.type === 'audio') parts.push(`[audio content]`);
        else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
          const res = block.resource as Record<string, unknown>;
          if (typeof res.text === 'string') parts.push(res.text);
          else parts.push(`[embedded resource${typeof res.uri === 'string' ? `: ${res.uri}` : ''}]`);
        } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
          parts.push(`[resource link: ${block.uri}]`);
        } else {
          try {
            parts.push(JSON.stringify(block));
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (!parts.length && result.structuredContent !== undefined) {
      try {
        parts.push(JSON.stringify(result.structuredContent));
      } catch {
        /* ignore */
      }
    }
    if (!parts.length) {
      try {
        parts.push(JSON.stringify(result));
      } catch {
        parts.push('(MCP tool returned no content)');
      }
    }
    const text = parts.join('\n').trim() || '(MCP tool returned no content)';
    return { text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n… [truncated]` : text, isError, raw: result };
  }
}
