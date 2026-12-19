import { Budget, BudgetExceededError } from '../core/budget.js';
import { Db, changesOf, newId, nowIso } from '../core/db.js';
import { SecretBox, safeEqual } from '../core/crypto.js';
import { logError, logEvent, safeErrorText } from '../core/redact.js';
import { titleFromText } from '../core/text.js';
import type { Env, ExecutionContext, ResolvedConfig } from '../env.js';
import { ensureBootstrap } from '../db/bootstrap.js';
import {
  createRunWithUserMessage,
  ensureChatSettingsRow,
  getActiveRunForSession,
  getMeta,
  getSettings,
} from '../db/repo.js';
import type { SettingsRow } from '../db/types.js';
import { runSlice } from '../agent/engine.js';
import { TelegramApi, type TelegramUpdate } from './api.js';
import { guessLanguage, t } from './i18n.js';
import { ensureSession, sendHtml, tr, type TgCtx } from './context.js';
import { handleCallback } from './callbacks.js';
import { handleCommand } from './commands.js';
import { handlePendingText } from './flows.js';

/** Header Telegram sends on every webhook request when `secret_token` is registered. */
export const WEBHOOK_SECRET_HEADER = 'X-Telegram-Bot-Api-Secret-Token';

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Verifies the webhook secret token in constant time. */
export function verifyWebhookSecret(request: Request, cfg: ResolvedConfig): boolean {
  const provided = request.headers.get(WEBHOOK_SECRET_HEADER) ?? '';
  if (!provided) return false;
  return safeEqual(provided, cfg.webhookSecret);
}

function cfgSecrets(cfg: ResolvedConfig): Array<string | null | undefined> {
  return [cfg.botToken, cfg.webhookSecret, cfg.masterKey];
}

/**
 * POST /telegram/webhook.
 *
 * Always answers quickly (Telegram retries updates that take too long or fail):
 * the update is authenticated, de-duplicated and then processed inside
 * `ctx.waitUntil(...)`, which gives the worker up to ~30 s after the response.
 * When the subrequest budget runs low mid-way, the resumable engine releases the
 * run and the `* * * * *` cron sweeper continues it in a fresh invocation.
 */
export async function handleTelegramWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  cfg: ResolvedConfig,
): Promise<Response> {
  if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
  if (!verifyWebhookSecret(request, cfg)) return jsonResponse({ ok: false, error: 'unauthorized' }, 403);

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }
  if (!update || typeof update.update_id !== 'number') {
    return jsonResponse({ ok: false, error: 'invalid_update' }, 400);
  }

  const budget = new Budget(cfg.subrequestBudget);
  ctx.waitUntil(
    processUpdate(env, cfg, update, budget).catch((error) => {
      logError('webhook.process_failed', error, { update_id: update.update_id }, cfgSecrets(cfg));
    }),
  );
  return jsonResponse({ ok: true }, 200);
}

/**
 * Processes one Telegram update. Exported separately so tests can await it directly.
 * Never throws for expected conditions (non-owner traffic, duplicates, budget limits).
 */
export async function processUpdate(env: Env, cfg: ResolvedConfig, update: TelegramUpdate, budget: Budget): Promise<void> {
  const msg = update.message;
  const cb = update.callback_query;
  if (!msg && !cb) return;

  /* 1. Allowlisted, private traffic only. */
  const sender = msg ? msg.from?.id : cb?.from?.id;
  if (sender === undefined || !cfg.ownerIds.includes(String(sender))) {
    logEvent('webhook.rejected', {
      update_id: update.update_id,
      reason: sender === undefined ? 'no_sender' : 'not_allowlisted',
      chat_type: msg?.chat?.type ?? 'callback',
    });
    // Setup helper: in a private chat, tell the sender their own numeric id so the owner can
    // add it to TELEGRAM_OWNER_ID. Costs one subrequest, touches no D1 tables, and groups or
    // foreign callbacks are still dropped silently.
    if (msg && sender !== undefined && msg.chat?.type === 'private' && String(msg.chat.id) === String(sender) && budget.canAfford(1)) {
      try {
        const api = new TelegramApi({ botToken: cfg.botToken, apiBase: cfg.telegramApiBase }, budget);
        const lang = guessLanguage(msg.from?.language_code);
        await api.sendMessage(String(sender), t(lang, 'misc.not_allowed', { id: String(sender) }));
      } catch {
        /* best-effort only */
      }
    }
    return;
  }
  const chatId = String(sender);
  if (msg) {
    if (msg.chat?.type !== 'private' || String(msg.chat?.id) !== chatId) return;
  }
  if (cb?.message && String(cb.message.chat.id) !== chatId) return;

  const db = new Db(env.DB, budget);
  /* Data tenant: everyone shares the first configured owner's workspace. */
  const ownerId = cfg.ownerId;

  /* 2. Update de-duplication (Telegram may redeliver on timeouts). INSERT OR IGNORE = 1 query. */
  let inserted = 0;
  try {
    const res = await db.run('INSERT OR IGNORE INTO processed_updates (update_id, received_at) VALUES (?, ?)', update.update_id, nowIso());
    inserted = changesOf(res);
  } catch (error) {
    logError('webhook.dedupe_failed', error, { update_id: update.update_id }, cfgSecrets(cfg));
    return;
  }
  if (inserted === 0) return;

  /* 3. First-run bootstrap (cached per isolate) + settings + initial language. */
  let settings: SettingsRow | null = null;
  try {
    await ensureBootstrap(db, ownerId);
    settings = await getSettings(db, chatId);
    if (!settings) settings = await ensureChatSettingsRow(db, ownerId, chatId);
    if (!settings) throw new Error('Settings row could not be created.');
    const langFlagKey = `lang_init:${chatId}`;
    const langInitialized = await getMeta(db, langFlagKey);
    if (!langInitialized) {
      const guessed = guessLanguage(msg?.from?.language_code ?? cb?.from?.language_code);
      const now = nowIso();
      const statements = [];
      if (settings.language !== guessed) {
        statements.push(db.stmt('UPDATE settings SET language = ?, updated_at = ? WHERE owner_id = ?', guessed, now, chatId));
        settings.language = guessed;
      }
      statements.push(db.stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', langFlagKey, now));
      await db.batch(statements);
    }
  } catch (error) {
    logError('webhook.settings_failed', error, { update_id: update.update_id }, cfgSecrets(cfg));
    return;
  }

  let box: SecretBox;
  try {
    box = await SecretBox.fromBase64(cfg.masterKey);
  } catch (error) {
    logError('webhook.master_key_invalid', error, { update_id: update.update_id }, cfgSecrets(cfg));
    return;
  }

  const api = new TelegramApi({ botToken: cfg.botToken, apiBase: cfg.telegramApiBase }, budget);
  const ctx: TgCtx = {
    env,
    cfg,
    budget,
    db,
    box,
    api,
    lang: settings.language === 'fa' ? 'fa' : 'en',
    ownerId,
    /* Replies go to the sender's private chat, even when data is shared. */
    chatId,
    settings,
  };

  /* 4. Dispatch. */
  try {
    if (cb) {
      await handleCallback(ctx, cb);
      return;
    }
    if (!msg) return;
    const raw = msg.text ?? msg.caption ?? '';
    const trimmed = raw.trim();
    if (!trimmed) {
      await sendHtml(ctx, tr(ctx, 'misc.unsupported'));
      return;
    }
    if (trimmed.startsWith('/')) {
      await handleCommand(ctx, trimmed);
      return;
    }
    const consumed = await handlePendingText(ctx, raw, msg.message_id);
    if (consumed) return;
    await handleUserText(ctx, raw);
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      logEvent('webhook.budget_exhausted', { update_id: update.update_id, kind: error.kind }, cfgSecrets(cfg));
      return;
    }
    logError('webhook.handle_failed', error, { update_id: update.update_id }, cfgSecrets(cfg));
    // Best effort: tell the owner something went wrong without leaking details.
    if (budget.remainingHard() >= 1) {
      try {
        await sendHtml(ctx, tr(ctx, 'cmd.error', { reason: safeErrorText(error, cfgSecrets(cfg), 160) }));
      } catch {
        /* ignore */
      }
    }
  }
}

/** Creates a run for a normal text message and starts its first engine slice. */
async function handleUserText(ctx: TgCtx, raw: string): Promise<void> {
  const text = raw.trim().slice(0, 4096);
  if (!text) return;
  const { session } = await ensureSession(ctx);
  const active = await getActiveRunForSession(ctx.db, session.id);
  if (active) {
    await sendHtml(ctx, tr(ctx, 'eng.busy'));
    return;
  }
  const newTitle = session.message_count === 0 ? titleFromText(text) : undefined;
  const runId = newId('r', 10);
  const { run } = await createRunWithUserMessage(
    ctx.db,
    {
      id: runId,
      owner_id: ctx.ownerId,
      session_id: session.id,
      chat_id: String(ctx.chatId),
      agent_id: session.agent_id,
      provider_id: session.provider_id,
      model_id: session.model_id,
      project_id: session.project_id,
      language: ctx.lang,
      max_steps: ctx.cfg.maxSteps,
    },
    session,
    text,
    newTitle,
  );
  try {
    await runSlice({ env: ctx.env, cfg: ctx.cfg, budget: ctx.budget, box: ctx.box, mode: 'webhook' }, run.id);
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      logEvent('webhook.engine_budget', { run_id: run.id }, cfgSecrets(ctx.cfg));
      return;
    }
    logError('webhook.engine_failed', error, { run_id: run.id }, cfgSecrets(ctx.cfg));
    // The run row already exists in 'queued' (or engine-released) state; the cron sweeper resumes it.
  }
}
