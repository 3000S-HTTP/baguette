/**
 * Minimal structural Cloudflare bindings used by BAGUETTE.
 * Keeping these local means the project has no dependency on generated
 * platform types and the same interfaces can be implemented by the Node test
 * harness (node:sqlite) without any platform shim.
 */

export interface D1Meta {
  changes?: number;
  last_row_id?: number;
  duration?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = unknown> {
  results: T[];
  success: boolean;
  meta: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface ScheduledController {
  cron: string;
  scheduledTime: number;
  noRetry(): void;
}

export interface Env {
  DB: D1Database;

  /** Telegram bot token from @BotFather (Worker secret). */
  TELEGRAM_BOT_TOKEN?: string;
  /** Random secret registered with setWebhook; verified on every webhook call (Worker secret). */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** Numeric Telegram user id of the single owner allowed to use the bot. */
  TELEGRAM_OWNER_ID?: string;
  /** Base64-encoded 32-byte AES-256 key for encrypting provider keys at rest (Worker secret). */
  MASTER_ENCRYPTION_KEY?: string;

  /** Optional tuning knobs (plain vars, all have safe defaults). */
  BAGUETTE_MAX_STEPS?: string;
  BAGUETTE_SLICE_MS?: string;
  BAGUETTE_SUBREQUEST_BUDGET?: string;
  BAGUETTE_MAX_HISTORY?: string;
  /** Allow http:// loopback provider URLs (useful for `wrangler dev` with a local gateway). */
  ALLOW_INSECURE_PROVIDER_URL?: string;

  /** Endpoint overrides used ONLY by local integration tests; defaults are official URLs. */
  TELEGRAM_API_BASE?: string;
  GITHUB_API_BASE?: string;
  GITHUB_RAW_BASE?: string;
  GITHUB_CODELOAD_BASE?: string;
}

export const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
export const DEFAULT_GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
export const DEFAULT_GITHUB_CODELOAD_BASE = 'https://codeload.github.com';

export function cfgInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = value === undefined ? NaN : Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Hard platform limit on Workers Free: 50 subrequests (fetch + D1/KV) per invocation. */
export const HARD_SUBREQUEST_LIMIT = 50;

export type ResolvedConfig = {
  /**
   * Primary owner (data tenant). All allowlisted accounts share this owner's
   * providers, agents, skills, sessions, projects and memory.
   */
  ownerId: string;
  /** Every Telegram user id allowed to use the bot (first entry is `ownerId`). */
  ownerIds: string[];
  botToken: string;
  webhookSecret: string;
  masterKey: string;
  maxSteps: number;
  sliceMs: number;
  subrequestBudget: number;
  maxHistory: number;
  allowInsecureProviderUrl: boolean;
  telegramApiBase: string;
  githubApiBase: string;
  githubRawBase: string;
  githubCodeloadBase: string;
};

export class ConfigError extends Error {
  constructor(public missing: string[]) {
    super(`BAGUETTE is not configured. Missing: ${missing.join(', ')}`);
  }
}

/**
 * Parses TELEGRAM_OWNER_ID as a list of Telegram user ids.
 * Accepts commas, semicolons and whitespace as separators; only digit sequences
 * are kept (Telegram user ids are numeric). The first id is the data tenant.
 */
export function parseOwnerIds(raw: string | undefined): string[] {
  const seen = new Set<string>();
  for (const token of String(raw ?? '').split(/[\s,;]+/)) {
    const id = token.trim();
    if (/^\d{1,20}$/.test(id)) seen.add(id);
  }
  return Array.from(seen);
}

/** True when the given Telegram user id is allowed to use this bot. */
export function isAllowedOwner(cfg: ResolvedConfig, id: number | string | undefined): boolean {
  return id !== undefined && cfg.ownerIds.includes(String(id));
}

/** Reads and validates required configuration. Throws ConfigError listing missing names (never values). */
export function resolveConfig(env: Env): ResolvedConfig {
  const missing: string[] = [];
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) missing.push('TELEGRAM_BOT_TOKEN');
  if (!env.TELEGRAM_WEBHOOK_SECRET?.trim()) missing.push('TELEGRAM_WEBHOOK_SECRET');
  const ownerIds = parseOwnerIds(env.TELEGRAM_OWNER_ID);
  if (!ownerIds.length) missing.push('TELEGRAM_OWNER_ID');
  if (!env.MASTER_ENCRYPTION_KEY?.trim()) missing.push('MASTER_ENCRYPTION_KEY');
  if (missing.length) throw new ConfigError(missing);
  return {
    ownerId: ownerIds[0]!,
    ownerIds,
    botToken: env.TELEGRAM_BOT_TOKEN!.trim(),
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET!.trim(),
    masterKey: env.MASTER_ENCRYPTION_KEY!.trim(),
    maxSteps: cfgInt(env.BAGUETTE_MAX_STEPS, 12, 1, 40),
    sliceMs: cfgInt(env.BAGUETTE_SLICE_MS, 20000, 2000, 90000),
    subrequestBudget: cfgInt(env.BAGUETTE_SUBREQUEST_BUDGET, 42, 16, HARD_SUBREQUEST_LIMIT - 2),
    maxHistory: cfgInt(env.BAGUETTE_MAX_HISTORY, 40, 6, 120),
    allowInsecureProviderUrl: env.ALLOW_INSECURE_PROVIDER_URL === 'true',
    telegramApiBase: (env.TELEGRAM_API_BASE || DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, ''),
    githubApiBase: (env.GITHUB_API_BASE || DEFAULT_GITHUB_API_BASE).replace(/\/+$/, ''),
    githubRawBase: (env.GITHUB_RAW_BASE || DEFAULT_GITHUB_RAW_BASE).replace(/\/+$/, ''),
    githubCodeloadBase: (env.GITHUB_CODELOAD_BASE || DEFAULT_GITHUB_CODELOAD_BASE).replace(/\/+$/, ''),
  };
}

/** Configuration check for /health: reports only names, never values. */
export function configStatus(env: Env): Record<string, boolean> {
  return {
    TELEGRAM_BOT_TOKEN: Boolean(env.TELEGRAM_BOT_TOKEN?.trim()),
    TELEGRAM_WEBHOOK_SECRET: Boolean(env.TELEGRAM_WEBHOOK_SECRET?.trim()),
    TELEGRAM_OWNER_ID: parseOwnerIds(env.TELEGRAM_OWNER_ID).length > 0,
    MASTER_ENCRYPTION_KEY: Boolean(env.MASTER_ENCRYPTION_KEY?.trim()),
    DB: Boolean(env.DB),
  };
}
