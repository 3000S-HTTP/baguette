import type { Budget } from '../core/budget.js';
import { Db, parseJson } from '../core/db.js';
import type { SecretBox } from '../core/crypto.js';
import type { Env, ResolvedConfig } from '../env.js';
import type { SessionRow, SettingsRow } from '../db/types.js';
import { createSession, getSession, updateSettings } from '../db/repo.js';
import { logError, safeErrorText } from '../core/redact.js';
import { TelegramApi, TelegramError, type InlineKeyboard, type SendOptions, type TelegramMessage } from './api.js';
import { t, type Lang } from './i18n.js';
import { escapeHtml, stripTelegramHtml } from './format.js';

/** Shared context for handling one Telegram update inside the webhook invocation. */
export type TgCtx = {
  env: Env;
  cfg: ResolvedConfig;
  budget: Budget;
  db: Db;
  box: SecretBox;
  api: TelegramApi;
  lang: Lang;
  /** Data tenant shared by every allowlisted Telegram account. */
  ownerId: string;
  /** Private chat of the account that sent this update (replies go here). */
  chatId: string | number;
  /** Per-chat UI settings row (keyed by chatId, not by the data tenant). */
  settings: SettingsRow;
};

export const PENDING_TTL_MS = 15 * 60_000;

export type PendingState = {
  kind: string;
  expires_at: number;
  [key: string]: unknown;
};

export function pendingOf(settings: Pick<SettingsRow, 'pending_state'>): PendingState | null {
  const parsed = parseJson<PendingState | null>(settings.pending_state, null);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.kind !== 'string') return null;
  if (typeof parsed.expires_at !== 'number' || parsed.expires_at < Date.now()) return null;
  return parsed;
}

/** Returns the pending state only when its kind matches one of `kinds`. */
export function pendingKind<K extends string>(settings: Pick<SettingsRow, 'pending_state'>, ...kinds: K[]): (PendingState & { kind: K }) | null {
  const p = pendingOf(settings);
  if (!p) return null;
  return (kinds as string[]).includes(p.kind) ? (p as PendingState & { kind: K }) : null;
}

export type PendingInput = { kind: string; [key: string]: unknown };

export async function setPending(ctx: TgCtx, state: PendingInput, ttlMs = PENDING_TTL_MS): Promise<PendingState> {
  const full: PendingState = { ...state, expires_at: Date.now() + ttlMs };
  const json = JSON.stringify(full);
  await ctx.db.run('UPDATE settings SET pending_state = ?, updated_at = ? WHERE owner_id = ?', json, new Date().toISOString(), String(ctx.chatId));
  ctx.settings.pending_state = json;
  return full;
}

export async function clearPending(ctx: TgCtx): Promise<void> {
  if (ctx.settings.pending_state === null) return;
  await ctx.db.run('UPDATE settings SET pending_state = NULL, updated_at = ? WHERE owner_id = ?', new Date().toISOString(), String(ctx.chatId));
  ctx.settings.pending_state = null;
}

export function tr(ctx: TgCtx, key: string, params: Record<string, string | number | boolean | null | undefined> = {}): string {
  return t(ctx.lang, key, params);
}

export function htmlEscape(value: unknown): string {
  return escapeHtml(String(value ?? ''));
}

export function ctxSecrets(ctx: TgCtx): Array<string | null | undefined> {
  return [ctx.cfg.botToken, ctx.cfg.webhookSecret, ctx.cfg.masterKey];
}

export function isHtmlParseError(error: unknown): boolean {
  if (!(error instanceof TelegramError)) return false;
  return /can't parse entities|can't find end of the entity|unsupported start tag|entity/i.test(error.description || error.message);
}

/** Sends an HTML message, falling back to plain text if Telegram rejects the markup. Never throws. */
export async function sendHtml(ctx: TgCtx, html: string, opts: SendOptions = {}): Promise<TelegramMessage | null> {
  try {
    return await ctx.api.sendMessage(ctx.chatId, html, opts);
  } catch (error) {
    if (isHtmlParseError(error)) {
      try {
        return await ctx.api.sendPlain(ctx.chatId, stripTelegramHtml(html), opts);
      } catch (e2) {
        logError('tg.send_failed', e2, {}, ctxSecrets(ctx));
        return null;
      }
    }
    logError('tg.send_failed', error, {}, ctxSecrets(ctx));
    return null;
  }
}

/** Edits an HTML message, falling back to plain text on parse errors. Never throws. */
export async function editHtml(ctx: TgCtx, messageId: number, html: string, opts: SendOptions = {}): Promise<boolean> {
  try {
    await ctx.api.editMessageText(ctx.chatId, messageId, html, opts);
    return true;
  } catch (error) {
    if (error instanceof TelegramError && /message is not modified/i.test(error.description)) return true;
    if (isHtmlParseError(error)) {
      try {
        await ctx.api.editPlain(ctx.chatId, messageId, stripTelegramHtml(html), opts);
        return true;
      } catch (e2) {
        logError('tg.edit_failed', e2, {}, ctxSecrets(ctx));
        return false;
      }
    }
    logError('tg.edit_failed', error, {}, ctxSecrets(ctx));
    return false;
  }
}

/** Sends a plain-text (escaped) message. Never throws. */
export async function sendText(ctx: TgCtx, text: string, opts: SendOptions = {}): Promise<TelegramMessage | null> {
  return sendHtml(ctx, escapeHtml(text), opts);
}

export function errorHtml(ctx: TgCtx, error: unknown, max = 300): string {
  const reason = safeErrorText(error, ctxSecrets(ctx), max);
  return tr(ctx, 'cmd.error', { reason: escapeHtml(reason) });
}

/** Sends an error message for `error` (redacted). Never throws. */
export async function sendError(ctx: TgCtx, error: unknown): Promise<void> {
  await sendHtml(ctx, errorHtml(ctx, error));
}

export function noopKeyboard(): InlineKeyboard {
  return { inline_keyboard: [] };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function buttonText(text: string, max = 28): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Returns the active chat session, creating (and activating) one when none exists. */
export async function ensureSession(ctx: TgCtx): Promise<{ session: SessionRow; created: boolean }> {
  if (ctx.settings.active_session_id) {
    const existing = await getSession(ctx.db, ctx.ownerId, ctx.settings.active_session_id);
    if (existing) return { session: existing, created: false };
  }
  const session = await createSession(ctx.db, ctx.ownerId, {
    title: t(ctx.lang, 'sess.default_title'),
    agent_id: ctx.settings.active_agent_id || 'general',
    project_id: ctx.settings.active_project_id ?? null,
  });
  await updateSettings(ctx.db, String(ctx.chatId), { active_session_id: session.id });
  ctx.settings.active_session_id = session.id;
  return { session, created: true };
}

export { TelegramApi };
