import type { Budget } from './budget.js';
import { redact } from './redact.js';

/** URL validation and bounded fetch helpers (safe URL handling / SSRF guards). */

export class UrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UrlError';
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.azure.internal',
]);

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (nums[2] === 0 || nums[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && nums[2] === 100) return true;
  if (a === 203 && b === 0 && nums[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // unique local fc00::/7
  if (/^fe[89ab]/.test(h)) return true; // link-local fe80::/10
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7);
    if (mapped.includes('.')) return isPrivateIpv4(mapped);
  }
  if (h.startsWith('64:ff9b:') || h.startsWith('2001:db8:')) return true;
  return false;
}

/** True for loopback/private/link-local/metadata hosts that web tools must never fetch. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host.startsWith('[') && host.endsWith(']')) return isPrivateIpv6(host);
  if (host.includes(':')) return isPrivateIpv6(host);
  if (isPrivateIpv4(host)) return true;
  if (!host.includes('.')) return true; // single-label intranet hostnames
  return false;
}

/** Validates a URL the agent's web tools may fetch. Only public http(s) URLs are allowed. */
export function validatePublicUrl(raw: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new UrlError('Invalid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UrlError('Only http(s) URLs are allowed.');
  if (url.username || url.password) throw new UrlError('URLs with embedded credentials are not allowed.');
  if (isPrivateHost(url.hostname)) throw new UrlError('Local, private and metadata hosts are blocked.');
  if (url.href.length > 2048) throw new UrlError('URL is too long.');
  return url;
}

/**
 * Validates an owner-supplied AI provider Base URL.
 * HTTPS is required. `http://` loopback URLs are accepted only when
 * ALLOW_INSECURE_PROVIDER_URL=true (useful with `wrangler dev` and a local gateway).
 */
export function validateProviderBaseUrl(raw: string, allowInsecureLoopback = false): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) throw new UrlError('Base URL must be 1-500 characters.');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UrlError('Enter a valid URL, for example https://api.example.com/v1');
  }
  if (url.username || url.password) throw new UrlError('Do not put credentials in the URL; use the API key setting.');
  if (url.search || url.hash) throw new UrlError('Base URL cannot contain query parameters or fragments.');
  if (url.protocol === 'https:') {
    // ok
  } else if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase();
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
    if (!(allowInsecureLoopback && loopback)) {
      throw new UrlError('Base URL must use https://. (http:// is only accepted for loopback when ALLOW_INSECURE_PROVIDER_URL=true in local dev.)');
    }
  } else {
    throw new UrlError('Base URL must use https://.');
  }
  return trimmed.replace(/\/+$/, '');
}

export type FetchTextResult = {
  status: number;
  ok: boolean;
  contentType: string;
  text: string;
  finalUrl: string;
  truncated: boolean;
};

export type SafeFetchOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  accept?: string;
  signal?: AbortSignal;
};

/**
 * Fetches a public URL with manual redirect validation, byte cap and timeout.
 * Every hop is charged to the invocation Budget.
 */
export async function safeFetchText(
  budget: Budget,
  input: string,
  options: SafeFetchOptions = {},
): Promise<FetchTextResult> {
  const timeoutMs = Math.min(options.timeoutMs ?? 15000, 30000);
  const maxBytes = Math.min(options.maxBytes ?? 180_000, 500_000);
  const maxRedirects = Math.min(options.maxRedirects ?? 3, 5);
  let current = validatePublicUrl(input);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    budget.spend(1, 'web_fetch');
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(current.href, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: options.accept ?? 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
        'User-Agent': 'BAGUETTE-Agent/1.0 (+Cloudflare Worker Free)',
        ...options.headers,
      },
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new UrlError(`Redirect without a Location header (HTTP ${response.status}).`);
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      current = validatePublicUrl(location, current.href);
      continue;
    }
    const contentType = response.headers.get('content-type') ?? '';
    const { text, truncated } = await readTextCapped(response, maxBytes);
    return {
      status: response.status,
      ok: response.ok,
      contentType,
      text,
      finalUrl: current.href,
      truncated,
    };
  }
  throw new UrlError('Too many redirects.');
}

async function readTextCapped(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readBodyCapped(response, maxBytes);
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return { text, truncated };
}

/** Reads a Response body with a hard byte cap. Returns truncated=true if more bytes were available. */
export async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes: combined, truncated };
}

/** Converts an HTML page into readable text without external dependencies. */
export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template|head|nav|footer|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<(br|hr)\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote|table|ul|ol)\s*>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '- ');
  s = s.replace(/<h([1-6])\b[^>]*>/gi, '\n## ');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeHtmlEntities(s);
  s = s.replace(/\r/g, '');
  s = s.replace(/[ \t\f\v]+/g, ' ');
  s = s.replace(/ *\n */g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  bull: '•', middot: '·', times: '×', divide: '÷', deg: '°', euro: '€', pound: '£', yen: '¥', sect: '§',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? safeFromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? safeFromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity] ?? match;
  });
}

function safeFromCodePoint(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export function shortError(error: unknown, secrets: Array<string | null | undefined> = []): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(message, secrets).slice(0, 500);
}
