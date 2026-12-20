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
  updateSession,
  updateSettings,
} from '../db/repo.js';
import type { SettingsRow } from '../db/types.js';
import { runSlice } from '../agent/engine.js';
import { TelegramApi, type TelegramIncomingMessage, type TelegramUpdate } from './api.js';
import { guessLanguage, t } from './i18n.js';
import { clearPending, ensureSession, htmlEscape, pendingKind, sendHtml, tr, type TgCtx } from './context.js';
import { handleCallback } from './callbacks.js';
import { handleCommand } from './commands.js';
import { handlePendingText } from './flows.js';
import { decodeUtf8, extractFileText, MAX_MEDIA_BYTES } from '../media/extract.js';
import {
  capUtf8Bytes,
  extractIncomingMedia,
  looksLikeSkillUpload,
  uploadProjectPath,
  type IncomingMediaRef,
} from '../media/incoming.js';
import { MediaError, saveMediaFile, VISION_IMAGE_MIMES, type AttachmentInput } from '../media/store.js';
import { installUploadedSkill, SkillError } from '../skills/manager.js';
import { createProject, findProject, getProject, putFile } from '../workspace/service.js';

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
    const media = extractIncomingMedia(msg);
    if (!trimmed && !media) {
      await sendHtml(ctx, tr(ctx, 'misc.unsupported'));
      return;
    }
    if (trimmed.startsWith('/')) {
      await handleCommand(ctx, trimmed);
      return;
    }
    if (media) {
      await handleIncomingMedia(ctx, msg, media, trimmed);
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

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Creates a run for a message (text and/or image attachments) and starts its first engine slice. */
async function startAgentRun(ctx: TgCtx, raw: string, attachments: AttachmentInput[] = []): Promise<boolean> {
  const text = raw.trim().slice(0, 4096);
  if (!text) return false;
  const { session } = await ensureSession(ctx);
  const active = await getActiveRunForSession(ctx.db, session.id);
  if (active) {
    await sendHtml(ctx, tr(ctx, 'eng.busy'));
    return false;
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
    attachments,
  );
  try {
    await runSlice({ env: ctx.env, cfg: ctx.cfg, budget: ctx.budget, box: ctx.box, mode: 'webhook' }, run.id);
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      logEvent('webhook.engine_budget', { run_id: run.id }, cfgSecrets(ctx.cfg));
      return true;
    }
    logError('webhook.engine_failed', error, { run_id: run.id }, cfgSecrets(ctx.cfg));
    // The run row already exists in 'queued' (or engine-released) state; the cron sweeper resumes it.
  }
  return true;
}

/** Creates a run for a normal text message and starts its first engine slice. */
async function handleUserText(ctx: TgCtx, raw: string): Promise<void> {
  await startAgentRun(ctx, raw, []);
}

/**
 * Handles an incoming photo/document/video/audio/voice/...:
 * - `/skill upload` pending → install the uploaded SKILL.md
 * - text/code and Office files → extract text and import into the active project for the agent
 * - images → stored in D1 and attached to the user message for a vision-capable model
 * - everything else → stored in D1 (≤ MAX_MEDIA_BYTES) and re-sendable with /files send <id>
 */
export async function handleIncomingMedia(
  ctx: TgCtx,
  msg: TelegramIncomingMessage,
  media: IncomingMediaRef,
  caption: string,
): Promise<void> {
  const displayName = media.fileName ?? `${media.kind}-${msg.message_id}`;
  if (media.size !== null && media.size > MAX_MEDIA_BYTES) {
    await sendHtml(ctx, tr(ctx, 'media.too_large', { name: htmlEscape(displayName), limit: formatFileSize(MAX_MEDIA_BYTES) }));
    return;
  }

  let bytes: Uint8Array;
  try {
    const file = await ctx.api.getFile(media.fileId);
    if (typeof file.file_size === 'number' && file.file_size > MAX_MEDIA_BYTES) {
      await sendHtml(ctx, tr(ctx, 'media.too_large', { name: htmlEscape(displayName), limit: formatFileSize(MAX_MEDIA_BYTES) }));
      return;
    }
    if (!file.file_path) {
      await sendHtml(ctx, tr(ctx, 'media.download_failed', { name: htmlEscape(displayName) }));
      return;
    }
    bytes = await ctx.api.downloadFile(file.file_path);
  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    logError('webhook.media_download_failed', error, { update_id: msg.message_id }, cfgSecrets(ctx.cfg));
    await sendHtml(ctx, tr(ctx, 'media.download_failed', { name: htmlEscape(displayName) }));
    return;
  }
  if (bytes.length > MAX_MEDIA_BYTES) {
    await sendHtml(ctx, tr(ctx, 'media.too_large', { name: htmlEscape(displayName), limit: formatFileSize(MAX_MEDIA_BYTES) }));
    return;
  }
  if (!bytes.length) {
    await sendHtml(ctx, tr(ctx, 'media.download_failed', { name: htmlEscape(displayName) }));
    return;
  }

  /* 1. Pending `/skill upload`: install SKILL.md from the uploaded document. */
  if (pendingKind(ctx.settings, 'skill_upload')) {
    if (!looksLikeSkillUpload(media)) {
      await sendHtml(ctx, tr(ctx, 'skill.upload_ask'));
      return;
    }
    try {
      const { skill } = await installUploadedSkill(ctx.db, ctx.ownerId, decodeUtf8(bytes), media.fileName);
      await clearPending(ctx);
      const warnings = skill.warnings.length ? skill.warnings.map((w) => `• ${htmlEscape(w)}`).join('\n') : '';
      await sendHtml(
        ctx,
        tr(ctx, 'skill.manual_installed', {
          name: htmlEscape(skill.name),
          updated: skill.updated ? 'updated' : 'new',
          warnings,
        }),
      );
    } catch (error) {
      if (error instanceof SkillError) {
        await sendHtml(ctx, tr(ctx, 'skill.manual_invalid', { reason: htmlEscape(error.message) }));
        return;
      }
      throw error;
    }
    return;
  }

  /* 2. Extract text / Office content and store the original bytes in D1. */
  const extracted = await extractFileText({ fileName: media.fileName, mime: media.mime, bytes });
  const isImage = media.kind === 'photo' || media.kind === 'sticker' || VISION_IMAGE_MIMES.has(media.mime.toLowerCase());
  let storedId: string | null = null;
  let storeError: string | null = null;
  try {
    const stored = await saveMediaFile(ctx.db, {
      ownerId: ctx.ownerId,
      kind: media.kind,
      fileName: displayName,
      mime: media.mime,
      bytes,
    });
    storedId = stored.id;
  } catch (error) {
    storeError = error instanceof MediaError ? error.message : 'Could not store this file.';
    logError('webhook.media_store_failed', error, { kind: media.kind }, cfgSecrets(ctx.cfg));
  }

  const trimmedCaption = caption.trim().slice(0, 2000);

  /* 3. Text / code / Office documents: import into the active project for the agent. */
  if (extracted.kind === 'text' || extracted.kind === 'office') {
    const { session } = await ensureSession(ctx);
    let project = ctx.settings.active_project_id ? await getProject(ctx.db, ctx.ownerId, ctx.settings.active_project_id) : null;
    if (!project) {
      project = await findProject(ctx.db, ctx.ownerId, 'uploads');
      if (!project) {
        project = await createProject(ctx.db, ctx.ownerId, { name: 'uploads', description: 'Files uploaded from Telegram' });
      }
      await updateSettings(ctx.db, String(ctx.chatId), { active_project_id: project.id });
      ctx.settings.active_project_id = project.id;
    }
    if (session.project_id !== project.id) {
      await updateSession(ctx.db, ctx.ownerId, session.id, { project_id: project.id });
      session.project_id = project.id;
    }
    const capped = capUtf8Bytes(extracted.text, 185_000);
    const path = uploadProjectPath(media.fileName, extracted.kind === 'text' ? 'upload.txt' : `upload.${extracted.format}`);
    let importedPath: string | null = null;
    let importError: string | null = null;
    try {
      const put = await putFile({
        db: ctx.db,
        ownerId: ctx.ownerId,
        project,
        rawPath: path,
        content: capped.text,
        action: 'create',
        source: 'upload',
        summary: `Uploaded ${displayName} from Telegram`,
      });
      importedPath = put.path;
    } catch (error) {
      importError = error instanceof Error ? error.message : 'import failed';
    }
    const note = importedPath
      ? tr(ctx, 'media.imported_note', {
          name: htmlEscape(displayName),
          path: htmlEscape(importedPath),
          project: htmlEscape(project.name),
          chars: capped.text.length,
          truncated: extracted.truncated || capped.truncated ? tr(ctx, 'media.truncated_suffix') : '',
        })
      : tr(ctx, 'media.import_failed_note', { name: htmlEscape(displayName), reason: htmlEscape(safeErrorText(importError ?? 'unknown', cfgSecrets(ctx.cfg), 160)) });
    const userText = trimmedCaption ? `${trimmedCaption}\n\n${note}` : note;
    await startAgentRun(ctx, userText, []);
    return;
  }

  /* 4. Images: attach to the user message so vision-capable models can see them. */
  if (isImage) {
    if (!storedId) {
      await sendHtml(ctx, tr(ctx, 'media.store_failed', { name: htmlEscape(displayName), reason: htmlEscape(storeError ?? 'storage error') }));
      return;
    }
    const captionText = trimmedCaption || tr(ctx, 'media.image_prompt');
    const attachment: AttachmentInput = {
      mediaId: storedId,
      kind: media.kind === 'photo' ? 'photo' : 'document',
      mime: media.mime,
    };
    const started = await startAgentRun(ctx, captionText, [attachment]);
    if (!started && ctx.budget.canAfford(2)) {
      // No active run could be created (e.g. empty text); acknowledge the stored image.
      await sendHtml(
        ctx,
        tr(ctx, 'media.stored', {
          name: htmlEscape(displayName),
          id: storedId,
          kind: media.kind,
          size: formatFileSize(bytes.length),
          hint: tr(ctx, 'media.stored_hint', { id: storedId }),
        }),
      );
    }
    return;
  }

  /* 5. Video/audio/voice/PDF/other binary formats: keep in D1 and allow re-sending. */
  if (!storedId) {
    await sendHtml(ctx, tr(ctx, 'media.store_failed', { name: htmlEscape(displayName), reason: htmlEscape(storeError ?? 'storage error') }));
    return;
  }
  const storedNote = tr(ctx, 'media.stored_note', {
    name: htmlEscape(displayName),
    id: storedId,
    kind: media.kind,
    size: formatFileSize(bytes.length),
  });
  if (trimmedCaption) {
    const userText = `${trimmedCaption}\n\n${storedNote}\n${tr(ctx, 'media.non_text_note')}`;
    await startAgentRun(ctx, userText, []);
    return;
  }
  await sendHtml(
    ctx,
    tr(ctx, 'media.stored', {
      name: htmlEscape(displayName),
      id: storedId,
      kind: media.kind,
      size: formatFileSize(bytes.length),
      hint: tr(ctx, 'media.stored_hint'),
    }),
  );
}
