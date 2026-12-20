import type { Protocol } from '../db/types.js';

export type ProviderToolCall = {
  id: string;
  name: string;
  /** Raw JSON string of arguments as emitted by the model. */
  arguments: string;
};

/** Image attachment for a user message (base64 data + MIME type). */
export type ProviderImage = { mime: string; dataB64: string };

export type ProviderMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: ProviderImage[] }
  | { role: 'assistant'; content: string; toolCalls?: ProviderToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export type ProviderToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type ChatRequest = {
  model: string;
  messages: ProviderMessage[];
  tools: ProviderToolSpec[];
  temperature?: number | null;
  maxTokens?: number | null;
};

export type ChatFinishReason = 'stop' | 'tool_calls' | 'length' | 'other';

export type ChatResult = {
  text: string;
  toolCalls: ProviderToolCall[];
  finishReason: ChatFinishReason;
  usage?: { input?: number; output?: number };
};

/** Decrypted provider configuration for a single call. Never log or persist this object. */
export type ResolvedProvider = {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string | null;
  headers: Record<string, string>;
  defaultModel: string | null;
  temperature: number | null;
  maxTokens: number | null;
};

export type CallOptions = {
  /** Per-attempt timeout. */
  timeoutMs?: number;
  /** Number of automatic retries for retryable failures (default 1). */
  maxRetries?: number;
  /** Extra secrets to redact from error messages. */
  secrets?: Array<string | null | undefined>;
  /** Optional external abort signal. */
  signal?: AbortSignal;
  /** Called before each HTTP attempt (for logging/tests). */
  onAttempt?: (attempt: number) => void;
};

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
    public readonly retryable = false,
    public readonly kind: 'network' | 'http' | 'parse' | 'config' | 'timeout' = 'http',
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export const FORBIDDEN_HEADER_NAMES: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'cookie',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'accept-encoding',
  'x-forwarded-for',
  'x-forwarded-host',
  'forwarded',
]);

export const MAX_CUSTOM_HEADERS = 12;

export type HeaderValidation = { headers: Record<string, string>; error?: string };

/** Validates and normalizes custom provider headers (multi-line "Name: Value" text or object). */
export function validateCustomHeaders(input: string | Record<string, string> | null | undefined): HeaderValidation {
  const headers: Record<string, string> = {};
  const entries: Array<[string, string]> = [];
  if (input === null || input === undefined) return { headers };
  if (typeof input === 'string') {
    const lines = input.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > MAX_CUSTOM_HEADERS) return { headers, error: `Too many headers (max ${MAX_CUSTOM_HEADERS}).` };
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) return { headers, error: `Invalid header line: ${line.slice(0, 40)} (expected "Name: Value").` };
      entries.push([line.slice(0, idx).trim(), line.slice(idx + 1).trim()]);
    }
  } else if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) entries.push([k, String(v ?? '')]);
    if (entries.length > MAX_CUSTOM_HEADERS) return { headers, error: `Too many headers (max ${MAX_CUSTOM_HEADERS}).` };
  } else {
    return { headers, error: 'Headers must be "Name: Value" lines.' };
  }
  let totalLength = 0;
  for (const [rawName, value] of entries) {
    const name = rawName.toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name)) {
      return { headers, error: `Invalid header name: ${rawName.slice(0, 30)}` };
    }
    if (FORBIDDEN_HEADER_NAMES.has(name)) return { headers, error: `Header "${name}" is not allowed.` };
    if (name === 'authorization' || name === 'x-api-key' || name === 'anthropic-version' || name === 'content-type') {
      return { headers, error: `Header "${name}" is managed by BAGUETTE and cannot be overridden.` };
    }
    if (/[\r\n\u0000]/.test(value)) return { headers, error: `Header "${name}" contains invalid characters.` };
    if (value.length > 2000) return { headers, error: `Header "${name}" is too long.` };
    totalLength += name.length + value.length;
    if (totalLength > 6000) return { headers, error: 'Custom headers are too large.' };
    headers[rawName] = value;
  }
  return { headers };
}

export function headersToText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

/** Turns provider error bodies into terse, redacted messages. */
export function extractErrorDetail(bodyText: string, secrets: Array<string | null | undefined> = []): string {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText) as any;
    detail =
      (typeof parsed?.error?.message === 'string' && parsed.error.message) ||
      (typeof parsed?.message === 'string' && parsed.message) ||
      (typeof parsed?.error === 'string' && parsed.error) ||
      (typeof parsed?.detail === 'string' && parsed.detail) ||
      '';
  } catch {
    detail = bodyText.replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  if (!detail) return '';
  let out = String(detail).replace(/\s+/g, ' ').trim().slice(0, 400);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  // Redact common key shapes even if the exact secret is unknown.
  out = out.replace(/sk-[A-Za-z0-9_-]{10,}/g, '[redacted]').replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
  return out;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/** Parses tool-call arguments JSON into an object for providers that require structured input. */
export function parseArgumentsObject(raw: string): Record<string, unknown> {
  const text = (raw ?? '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { value: parsed };
  } catch {
    return {};
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}
