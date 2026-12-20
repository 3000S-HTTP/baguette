import { nowIso, parseJson } from '../core/db.js';
import { validateProviderBaseUrl, UrlError } from '../core/http.js';
import { safeErrorText } from '../core/redact.js';
import { validateCustomHeaders } from '../providers/types.js';
import type { Protocol } from '../db/types.js';
import {
  createProvider,
  getAgent,
  getProvider,
  listProviders,
  rememberModel,
  setSecret,
  updateAgent,
  updateProvider,
  updateSession,
  updateSettings,
} from '../db/repo.js';
import type { ProviderRow } from '../db/types.js';
import { createProject, validateProjectName } from '../workspace/service.js';
import { createAgentSkill, getSkill, installManualSkill, SkillError } from '../skills/manager.js';
import { TOOL_NAMES } from '../tools/names.js';
import {
  createMcpServer,
  McpError,
  refreshMcpServer,
  validateMcpHeaders,
  validateMcpServerUrl,
} from '../mcp/servers.js';
import type { InlineKeyboard, TelegramButton } from './api.js';
import { t, type Lang } from './i18n.js';
import { escapeHtml } from './format.js';
import {
  clearPending,
  ctxSecrets,
  editHtml,
  ensureSession,
  htmlEscape,
  pendingOf,
  sendError,
  sendHtml,
  setPending,
  tr,
  type PendingState,
  type TgCtx,
} from './context.js';
import { promptKeyboard } from './keyboards.js';

/* --------------------------------------------------------------- shared lookups */

/** Finds one of the owner's providers by id, exact name (case-insensitive) or unique substring. */
export async function findProviderByQuery(ctx: TgCtx, raw: string): Promise<ProviderRow | null> {
  const q = raw.trim();
  if (!q) return null;
  const providers = await listProviders(ctx.db, ctx.ownerId);
  const lower = q.toLowerCase();
  return (
    providers.find((p) => p.id === q) ??
    providers.find((p) => p.name.toLowerCase() === lower) ??
    providers.find((p) => p.name.toLowerCase().includes(lower)) ??
    null
  );
}

export function protocolLabel(lang: Lang, protocol: Protocol): string {
  return t(lang, `flow.protocol_label_${protocol}`);
}

export function protocolKeyboard(lang: Lang): InlineKeyboard {
  const rows: TelegramButton[][] = [
    [{ text: t(lang, 'flow.protocol_label_openai'), callback_data: 'pr:openai' }],
    [{ text: t(lang, 'flow.protocol_label_anthropic'), callback_data: 'pr:anthropic' }],
    [{ text: t(lang, 'flow.protocol_label_responses'), callback_data: 'pr:responses' }],
    [{ text: t(lang, 'btn.cancel'), callback_data: 'fl:abort' }],
  ];
  return { inline_keyboard: rows };
}

function validKey(text: string): boolean {
  const key = text.trim();
  return key.length >= 8 && key.length <= 500 && !/\s/.test(key);
}

function validModelId(text: string): boolean {
  const model = text.trim();
  return model.length >= 1 && model.length <= 100 && !/\s/.test(model);
}

/* --------------------------------------------------------------- provider add flow */

export type ProviderDraft = PendingState & {
  kind: 'provider_add';
  step: 'name' | 'baseurl' | 'protocol' | 'apikey' | 'headers' | 'model' | 'temperature' | 'maxtokens';
  name?: string;
  base_url?: string;
  protocol?: Protocol;
  api_key_enc?: string | null;
  headers_enc?: string | null;
  headers_count?: number;
  default_model?: string | null;
  temperature?: number | null;
  max_tokens?: number | null;
};

export async function startProviderAdd(ctx: TgCtx): Promise<void> {
  await setPending(ctx, { kind: 'provider_add', step: 'name' });
  await sendHtml(ctx, tr(ctx, 'flow.name'), { replyMarkup: promptKeyboard(ctx.lang, false) });
}

function isOptionalStep(step: string): boolean {
  return step === 'apikey' || step === 'headers' || step === 'model' || step === 'temperature' || step === 'maxtokens';
}

function stepPrompt(ctx: TgCtx, step: string): { html: string; keyboard: InlineKeyboard } | null {
  switch (step) {
    case 'baseurl':
      return { html: tr(ctx, 'flow.baseurl'), keyboard: promptKeyboard(ctx.lang, false) };
    case 'protocol':
      return { html: tr(ctx, 'flow.protocol'), keyboard: protocolKeyboard(ctx.lang) };
    case 'apikey':
      return { html: tr(ctx, 'flow.apikey'), keyboard: promptKeyboard(ctx.lang, true) };
    case 'headers':
      return { html: tr(ctx, 'flow.headers'), keyboard: promptKeyboard(ctx.lang, true) };
    case 'model':
      return { html: tr(ctx, 'flow.model'), keyboard: promptKeyboard(ctx.lang, true) };
    case 'temperature':
      return { html: tr(ctx, 'flow.temperature'), keyboard: promptKeyboard(ctx.lang, true) };
    case 'maxtokens':
      return { html: tr(ctx, 'flow.maxtokens'), keyboard: promptKeyboard(ctx.lang, true) };
    default:
      return null;
  }
}

async function saveDraft(ctx: TgCtx, draft: ProviderDraft, patch: Partial<ProviderDraft>): Promise<ProviderDraft> {
  const next: ProviderDraft = { ...draft, ...patch };
  const { expires_at: _drop, ...rest } = next;
  void _drop;
  await setPending(ctx, rest);
  return next;
}

async function sendStep(ctx: TgCtx, step: string): Promise<void> {
  const prompt = stepPrompt(ctx, step);
  if (prompt) await sendHtml(ctx, prompt.html, { replyMarkup: prompt.keyboard });
}

async function finishProviderAdd(ctx: TgCtx, draft: ProviderDraft): Promise<void> {
  const existing = await listProviders(ctx.db, ctx.ownerId);
  const isDefault = existing.length === 0;
  const name = String(draft.name ?? '').slice(0, 40);
  const protocol: Protocol = draft.protocol === 'anthropic' || draft.protocol === 'responses' ? draft.protocol : 'openai';
  await createProvider(ctx.db, ctx.ownerId, {
    name,
    protocol,
    base_url: String(draft.base_url ?? ''),
    api_key_enc: draft.api_key_enc ?? null,
    headers_enc: draft.headers_enc ?? null,
    default_model: draft.default_model ?? null,
    temperature: draft.temperature ?? null,
    max_tokens: draft.max_tokens ?? null,
    is_default: isDefault,
  });
  await clearPending(ctx);
  const modelText = draft.default_model ? `<code>${htmlEscape(draft.default_model)}</code>` : `<i>${htmlEscape(tr(ctx, 'misc.none'))}</i>`;
  await sendHtml(
    ctx,
    tr(ctx, 'flow.created', {
      name: htmlEscape(name),
      protocol: htmlEscape(protocolLabel(ctx.lang, protocol)),
      defaultNote: isDefault ? tr(ctx, 'flow.default_note') : '',
      url: htmlEscape(draft.base_url ?? ''),
      model: modelText,
      temp: draft.temperature ?? 0.4,
      maxTokens: draft.max_tokens ?? 2048,
    }),
  );
}

async function handleProviderAddText(ctx: TgCtx, draft: ProviderDraft, text: string, msgId: number): Promise<void> {
  const raw = text.trim();
  switch (draft.step) {
    case 'name': {
      const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (name.length < 1 || name.length > 40) {
        await sendHtml(ctx, tr(ctx, 'flow.invalid_name'));
        return;
      }
      draft = await saveDraft(ctx, draft, { name, step: 'baseurl' });
      await sendStep(ctx, 'baseurl');
      void draft;
      return;
    }
    case 'baseurl': {
      let url: string;
      try {
        url = validateProviderBaseUrl(raw, ctx.cfg.allowInsecureProviderUrl);
      } catch (error) {
        const reason = escapeHtml(safeErrorText(error, ctxSecrets(ctx), 240));
        await sendHtml(ctx, tr(ctx, 'flow.invalid_url', { reason }));
        return;
      }
      draft = await saveDraft(ctx, draft, { base_url: url, step: 'protocol' });
      await sendStep(ctx, 'protocol');
      return;
    }
    case 'protocol': {
      // Protocol is chosen with buttons; accept plain names typed manually as a convenience.
      const lower = raw.toLowerCase();
      const typed: Protocol | null = lower === 'openai' ? 'openai' : lower === 'anthropic' ? 'anthropic' : lower === 'responses' ? 'responses' : null;
      if (!typed) {
        await sendStep(ctx, 'protocol');
        return;
      }
      draft = await saveDraft(ctx, draft, { protocol: typed, step: 'apikey' });
      await sendStep(ctx, 'apikey');
      return;
    }
    case 'apikey': {
      // The message contains a secret: remove it from the chat right away.
      await ctx.api.deleteMessage(ctx.chatId, msgId);
      if (!validKey(raw)) {
        await sendHtml(ctx, tr(ctx, 'flow.invalid_key'));
        return;
      }
      const sealed = await ctx.box.seal(raw);
      draft = await saveDraft(ctx, draft, { api_key_enc: sealed, step: 'headers' });
      await sendStep(ctx, 'headers');
      return;
    }
    case 'headers': {
      const result = validateCustomHeaders(raw);
      if (result.error) {
        const reason = escapeHtml(safeErrorText(result.error, ctxSecrets(ctx), 240));
        await sendHtml(ctx, tr(ctx, 'flow.invalid_headers', { reason }));
        return;
      }
      const count = Object.keys(result.headers).length;
      const sealed = count ? await ctx.box.seal(JSON.stringify(result.headers)) : null;
      draft = await saveDraft(ctx, draft, { headers_enc: sealed, headers_count: count, step: 'model' });
      await sendStep(ctx, 'model');
      return;
    }
    case 'model': {
      if (!validModelId(raw)) {
        await sendHtml(ctx, tr(ctx, 'flow.invalid_model'));
        return;
      }
      draft = await saveDraft(ctx, draft, { default_model: raw, step: 'temperature' });
      await sendStep(ctx, 'temperature');
      return;
    }
    case 'temperature': {
      const value = Number(raw.replace(/[٫]/g, '.').replace(/[،,]/g, '.'));
      if (!Number.isFinite(value) || value < 0 || value > 2) {
        await sendHtml(ctx, tr(ctx, 'flow.invalid_temp'));
        return;
      }
      draft = await saveDraft(ctx, draft, { temperature: Math.round(value * 100) / 100, step: 'maxtokens' });
      await sendStep(ctx, 'maxtokens');
      return;
    }
    case 'maxtokens': {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 256 || value > 32000) {
        await sendHtml(ctx, tr(ctx, 'flow.invalid_maxtokens'));
        return;
      }
      draft = await saveDraft(ctx, draft, { max_tokens: value });
      await finishProviderAdd(ctx, draft);
      return;
    }
    default: {
      await clearPending(ctx);
      return;
    }
  }
}

/** Applies Skip to the current provider-add step. Returns false when the step cannot be skipped. */
export async function skipProviderAdd(ctx: TgCtx, draft: ProviderDraft): Promise<boolean> {
  switch (draft.step) {
    case 'apikey':
      await saveDraft(ctx, draft, { api_key_enc: null, step: 'headers' });
      return true;
    case 'headers':
      await saveDraft(ctx, draft, { headers_enc: null, headers_count: 0, step: 'model' });
      return true;
    case 'model':
      await saveDraft(ctx, draft, { default_model: null, step: 'temperature' });
      return true;
    case 'temperature':
      await saveDraft(ctx, draft, { temperature: null, step: 'maxtokens' });
      return true;
    case 'maxtokens': {
      const next = await saveDraft(ctx, draft, { max_tokens: null });
      await finishProviderAdd(ctx, next);
      return true;
    }
    default:
      return false;
  }
}

/** Protocol button during the provider add flow. Edits the protocol prompt into the API-key prompt. */
export async function chooseProtocol(ctx: TgCtx, protocol: string, messageId: number): Promise<void> {
  const draft = pendingOf(ctx.settings);
  if (!draft || draft.kind !== 'provider_add' || draft.step !== 'protocol') {
    await sendHtml(ctx, tr(ctx, 'cmd.btn.expired'));
    return;
  }
  if (protocol !== 'openai' && protocol !== 'anthropic' && protocol !== 'responses') {
    await sendHtml(ctx, tr(ctx, 'cmd.btn.expired'));
    return;
  }
  const next = await saveDraft(ctx, draft as ProviderDraft, { protocol, step: 'apikey' });
  void next;
  await editHtml(ctx, messageId, tr(ctx, 'flow.apikey'), { replyMarkup: promptKeyboard(ctx.lang, true) });
}

/* --------------------------------------------------------------- skill-create wizard */

export type SkillNewDraft = PendingState & {
  kind: 'skill_new';
  step: 'name' | 'description' | 'tools' | 'triggers' | 'instructions';
  name?: string;
  description?: string;
  tools?: string;
  triggers?: string;
};

function splitSkillList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,،]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

async function saveSkillDraft(ctx: TgCtx, draft: SkillNewDraft, patch: Partial<SkillNewDraft>): Promise<SkillNewDraft> {
  const next: SkillNewDraft = { ...draft, ...patch };
  const { expires_at: _drop, ...rest } = next;
  void _drop;
  await setPending(ctx, rest);
  return next;
}

function skillStepHtml(ctx: TgCtx, step: string): string {
  const toolsList = TOOL_NAMES.join(', ');
  switch (step) {
    case 'name':
      return tr(ctx, 'skill.wizard.name');
    case 'description':
      return tr(ctx, 'skill.wizard.description');
    case 'tools':
      return tr(ctx, 'skill.wizard.tools', { tools: htmlEscape(toolsList.slice(0, 1800)) });
    case 'triggers':
      return tr(ctx, 'skill.wizard.triggers');
    case 'instructions':
      return tr(ctx, 'skill.wizard.instructions');
    default:
      return tr(ctx, 'skill.wizard.name');
  }
}

export async function startSkillNew(ctx: TgCtx): Promise<void> {
  await setPending(ctx, { kind: 'skill_new', step: 'name' });
  await sendHtml(ctx, skillStepHtml(ctx, 'name'), { replyMarkup: promptKeyboard(ctx.lang, false) });
}

async function sendSkillStep(ctx: TgCtx, step: string): Promise<void> {
  const optional = step === 'tools' || step === 'triggers';
  await sendHtml(ctx, skillStepHtml(ctx, step), { replyMarkup: promptKeyboard(ctx.lang, optional) });
}

async function finishSkillNew(ctx: TgCtx, draft: SkillNewDraft): Promise<void> {
  try {
    const result = await createAgentSkill({
      db: ctx.db,
      ownerId: ctx.ownerId,
      name: String(draft.name ?? ''),
      description: String(draft.description ?? ''),
      instructions: String(draft.instructions ?? ''),
      tools: splitSkillList(draft.tools),
      triggers: splitSkillList(draft.triggers),
      overwrite: true,
    });
    await clearPending(ctx);
    const s = result.skill;
    const warnings = s.warnings.length ? s.warnings.map((w) => `• ${escapeHtml(w)}`).join('\n') : '';
    await sendHtml(
      ctx,
      tr(ctx, 'skill.wizard.done', {
        name: htmlEscape(s.name),
        updated: s.updated ? 'updated' : 'new',
        tools: htmlEscape(s.tools === null ? tr(ctx, 'skill.tools_none') : s.tools.join(', ') || '—'),
        warnings,
      }),
    );
  } catch (error) {
    if (error instanceof SkillError) {
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'cmd.error', { reason: htmlEscape(error.message) }));
      return;
    }
    throw error;
  }
}

async function handleSkillNewText(ctx: TgCtx, draft: SkillNewDraft, raw: string): Promise<void> {
  switch (draft.step) {
    case 'name': {
      const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (name.length < 2 || name.length > 64) {
        await sendHtml(ctx, tr(ctx, 'skill.wizard.invalid_name'));
        return;
      }
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      const existing = slug ? await getSkill(ctx.db, ctx.ownerId, slug) : null;
      if (existing && existing.source === 'builtin') {
        await sendHtml(ctx, tr(ctx, 'skill.wizard.builtin_name', { name: htmlEscape(existing.id) }));
        return;
      }
      await saveSkillDraft(ctx, draft, { name, step: 'description' });
      await sendSkillStep(ctx, 'description');
      return;
    }
    case 'description': {
      const description = raw.replace(/\s+/g, ' ').trim();
      if (description.length < 8 || description.length > 1024) {
        await sendHtml(ctx, tr(ctx, 'skill.wizard.invalid_description'));
        return;
      }
      await saveSkillDraft(ctx, draft, { description, step: 'tools' });
      await sendSkillStep(ctx, 'tools');
      return;
    }
    case 'tools': {
      const value = /^(none|no|-|skip)$/i.test(raw) ? '' : raw.slice(0, 1200);
      await saveSkillDraft(ctx, draft, { tools: value, step: 'triggers' });
      await sendSkillStep(ctx, 'triggers');
      return;
    }
    case 'triggers': {
      const value = /^(none|no|-|skip)$/i.test(raw) ? '' : raw.slice(0, 400);
      await saveSkillDraft(ctx, draft, { triggers: value, step: 'instructions' });
      await sendSkillStep(ctx, 'instructions');
      return;
    }
    case 'instructions': {
      const instructions = raw.replace(/\r\n/g, '\n').trim();
      if (instructions.length < 20) {
        await sendHtml(ctx, tr(ctx, 'skill.wizard.invalid_instructions'));
        return;
      }
      const next = await saveSkillDraft(ctx, draft, { instructions });
      await finishSkillNew(ctx, next);
      return;
    }
    default:
      await clearPending(ctx);
      return;
  }
}

export async function skipSkillNew(ctx: TgCtx, draft: SkillNewDraft): Promise<boolean> {
  if (draft.step === 'tools') {
    await saveSkillDraft(ctx, draft, { tools: '', step: 'triggers' });
    await sendSkillStep(ctx, 'triggers');
    return true;
  }
  if (draft.step === 'triggers') {
    await saveSkillDraft(ctx, draft, { triggers: '', step: 'instructions' });
    await sendSkillStep(ctx, 'instructions');
    return true;
  }
  return false;
}

/* --------------------------------------------------------------- MCP server add wizard */

export type McpAddDraft = PendingState & {
  kind: 'mcp_add';
  step: 'name' | 'url' | 'headers';
  name?: string;
  url?: string;
  headers?: string;
};

async function saveMcpDraft(ctx: TgCtx, draft: McpAddDraft, patch: Partial<McpAddDraft>): Promise<McpAddDraft> {
  const next: McpAddDraft = { ...draft, ...patch };
  const { expires_at: _drop, ...rest } = next;
  void _drop;
  await setPending(ctx, rest);
  return next;
}

function mcpStepPrompt(ctx: TgCtx, step: string): { html: string; keyboard: InlineKeyboard } | null {
  switch (step) {
    case 'name':
      return { html: tr(ctx, 'mcp.wizard.name'), keyboard: promptKeyboard(ctx.lang, false) };
    case 'url':
      return { html: tr(ctx, 'mcp.wizard.url'), keyboard: promptKeyboard(ctx.lang, false) };
    case 'headers':
      return { html: tr(ctx, 'mcp.wizard.headers'), keyboard: promptKeyboard(ctx.lang, true) };
    default:
      return null;
  }
}

async function sendMcpStep(ctx: TgCtx, step: string): Promise<void> {
  const prompt = mcpStepPrompt(ctx, step);
  if (prompt) await sendHtml(ctx, prompt.html, { replyMarkup: prompt.keyboard });
}

export async function startMcpAdd(ctx: TgCtx): Promise<void> {
  await setPending(ctx, { kind: 'mcp_add', step: 'name' });
  await sendMcpStep(ctx, 'name');
}

async function finishMcpAdd(ctx: TgCtx, draft: McpAddDraft): Promise<void> {
  const name = String(draft.name ?? '');
  const url = String(draft.url ?? '');
  const parsedHeaders = validateMcpHeaders(draft.headers ?? '');
  if (parsedHeaders.error) {
    await sendHtml(ctx, tr(ctx, 'mcp.wizard.invalid_headers', { reason: htmlEscape(parsedHeaders.error) }));
    return;
  }
  let server;
  try {
    server = await createMcpServer({ db: ctx.db, ownerId: ctx.ownerId, name, url, headers: parsedHeaders.headers, box: ctx.box });
  } catch (error) {
    await clearPending(ctx);
    await sendError(ctx, error);
    return;
  }
  await clearPending(ctx);
  let toolsLine = tr(ctx, 'mcp.added_not_refreshed');
  if (ctx.budget.canAfford(7)) {
    try {
      const { tools } = await refreshMcpServer({ db: ctx.db, ownerId: ctx.ownerId, server, budget: ctx.budget, box: ctx.box });
      toolsLine = tools.length
        ? tr(ctx, 'mcp.added_tools', {
            count: tools.length,
            list: htmlEscape(tools.slice(0, 25).map((t) => `• ${t.name}`).join('\n')),
          })
        : tr(ctx, 'mcp.added_no_tools');
    } catch (error) {
      const reason = error instanceof McpError || error instanceof Error ? error.message : 'connection failed';
      toolsLine = tr(ctx, 'mcp.added_refresh_failed', { reason: htmlEscape(safeErrorText(reason, ctxSecrets(ctx), 220)) });
    }
  }
  await sendHtml(
    ctx,
    tr(ctx, 'mcp.added', {
      name: htmlEscape(server.name),
      id: htmlEscape(server.id),
      url: htmlEscape(server.url),
      tools: toolsLine,
    }),
  );
}

async function handleMcpAddText(ctx: TgCtx, draft: McpAddDraft, raw: string, msgId: number): Promise<void> {
  switch (draft.step) {
    case 'name': {
      const name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (name.length < 2 || name.length > 40) {
        await sendHtml(ctx, tr(ctx, 'mcp.wizard.invalid_name'));
        return;
      }
      await saveMcpDraft(ctx, draft, { name, step: 'url' });
      await sendMcpStep(ctx, 'url');
      return;
    }
    case 'url': {
      let url: string;
      try {
        url = validateMcpServerUrl(raw);
      } catch (error) {
        await sendHtml(ctx, tr(ctx, 'mcp.wizard.invalid_url', { reason: htmlEscape(safeErrorText(error, ctxSecrets(ctx), 220)) }));
        return;
      }
      await saveMcpDraft(ctx, draft, { url, step: 'headers' });
      await sendMcpStep(ctx, 'headers');
      return;
    }
    case 'headers': {
      // Headers frequently contain API tokens: remove the message from the chat right away.
      await ctx.api.deleteMessage(ctx.chatId, msgId);
      const parsed = validateMcpHeaders(raw);
      if (parsed.error) {
        await sendHtml(ctx, tr(ctx, 'mcp.wizard.invalid_headers', { reason: htmlEscape(safeErrorText(parsed.error, ctxSecrets(ctx), 220)) }));
        return;
      }
      const headerText = Object.entries(parsed.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n');
      const next = await saveMcpDraft(ctx, draft, { headers: headerText });
      await finishMcpAdd(ctx, next);
      return;
    }
    default:
      await clearPending(ctx);
      return;
  }
}

export async function skipMcpAdd(ctx: TgCtx, draft: McpAddDraft): Promise<boolean> {
  if (draft.step === 'headers') {
    const next = await saveMcpDraft(ctx, draft, { headers: '' });
    await finishMcpAdd(ctx, next);
    return true;
  }
  return false;
}

/* --------------------------------------------------------------- other pending flows */

async function applyCustomModel(ctx: TgCtx, state: PendingState, raw: string): Promise<void> {
  if (!validModelId(raw)) {
    await sendHtml(ctx, tr(ctx, 'model.invalid'));
    return;
  }
  const providerId = String(state.providerId ?? '');
  const provider = providerId ? await getProvider(ctx.db, ctx.ownerId, providerId) : null;
  if (!provider) {
    await clearPending(ctx);
    await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(providerId || '?') }));
    return;
  }
  const model = raw.trim();
  await rememberModel(ctx.db, ctx.ownerId, provider.id, model, { touch: true });
  if (state.target === 'agent' && typeof state.agentId === 'string') {
    const agentId = state.agentId;
    await updateAgent(ctx.db, agentId, { provider_id: provider.id, model_id: model });
    const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
    await clearPending(ctx);
    await sendHtml(
      ctx,
      tr(ctx, 'model.agent_selected', {
        agent: htmlEscape(agent?.name ?? agentId),
        model: htmlEscape(model),
        provider: htmlEscape(provider.name),
      }),
    );
    return;
  }
  const { session } = await ensureSession(ctx);
  await updateSession(ctx.db, ctx.ownerId, session.id, { provider_id: provider.id, model_id: model });
  await clearPending(ctx);
  await sendHtml(
    ctx,
    tr(ctx, 'model.selected', { model: htmlEscape(model), provider: htmlEscape(provider.name) }),
  );
}

/**
 * Handles a plain-text message while a pending input flow is active.
 * Returns true when the message was consumed by the flow.
 */
export async function handlePendingText(ctx: TgCtx, text: string, msgId: number): Promise<boolean> {
  if (!ctx.settings.pending_state) return false;
  const pending = pendingOf(ctx.settings);
  if (!pending) {
    await clearPending(ctx);
    await sendHtml(ctx, tr(ctx, 'cmd.flow.expired'));
    return true;
  }
  const raw = text.trim();
  switch (pending.kind) {
    case 'provider_add':
      await handleProviderAddText(ctx, pending as ProviderDraft, raw, msgId);
      return true;
    case 'apikey': {
      const providerId = String(pending.providerId ?? '');
      // Always remove the secret-bearing message from the chat first.
      await ctx.api.deleteMessage(ctx.chatId, msgId);
      const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
      if (!provider) {
        await clearPending(ctx);
        await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(providerId) }));
        return true;
      }
      if (raw === '/skip' || raw.toLowerCase() === '/remove') {
        await updateProvider(ctx.db, ctx.ownerId, provider.id, { api_key_enc: null });
        await clearPending(ctx);
        await sendHtml(ctx, tr(ctx, 'flow.apikey_cleared', { name: htmlEscape(provider.name) }));
        return true;
      }
      if (!validKey(raw)) {
        await sendHtml(ctx, tr(ctx, 'flow.invalid_key'));
        return true;
      }
      const sealed = await ctx.box.seal(raw);
      await updateProvider(ctx.db, ctx.ownerId, provider.id, { api_key_enc: sealed });
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'flow.apikey_saved', { name: htmlEscape(provider.name) }));
      return true;
    }
    case 'baseurl': {
      const providerId = String(pending.providerId ?? '');
      const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
      if (!provider) {
        await clearPending(ctx);
        await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(providerId) }));
        return true;
      }
      let url: string;
      try {
        url = validateProviderBaseUrl(raw, ctx.cfg.allowInsecureProviderUrl);
      } catch (error) {
        const reason = escapeHtml(safeErrorText(error, ctxSecrets(ctx), 240));
        await sendHtml(ctx, tr(ctx, 'flow.invalid_url', { reason }));
        return true;
      }
      await updateProvider(ctx.db, ctx.ownerId, provider.id, { base_url: url });
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'flow.baseurl_saved', { name: htmlEscape(provider.name), url: htmlEscape(url) }));
      return true;
    }
    case 'model_custom':
    case 'model_pick':
      await applyCustomModel(ctx, pending, raw);
      return true;
    case 'agent_prompt': {
      const agentId = String(pending.agentId ?? '');
      if (raw.length < 10 || raw.length > 4000) {
        await sendHtml(ctx, tr(ctx, 'agent.prompt_invalid'));
        return true;
      }
      const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
      if (!agent) {
        await clearPending(ctx);
        await sendHtml(ctx, tr(ctx, 'cmd.flow.expired'));
        return true;
      }
      await updateAgent(ctx.db, agentId, { system_prompt: raw });
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'agent.prompt_saved', { name: htmlEscape(agent.name), count: raw.length }));
      return true;
    }
    case 'github_token': {
      await ctx.api.deleteMessage(ctx.chatId, msgId);
      const token = raw.trim();
      if (token.length < 20 || token.length > 255 || /\s/.test(token)) {
        await sendHtml(ctx, tr(ctx, 'set.github_invalid'));
        return true;
      }
      const sealed = await ctx.box.seal(token);
      await setSecret(ctx.db, ctx.ownerId, 'github_token', sealed);
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'set.github_saved'));
      return true;
    }
    case 'skill_new':
      await handleSkillNewText(ctx, pending as SkillNewDraft, raw);
      return true;
    case 'mcp_add':
      await handleMcpAddText(ctx, pending as McpAddDraft, raw, msgId);
      return true;
    case 'skill_manual':
    case 'skill_upload': {
      try {
        const { skill } = await installManualSkill(ctx.db, ctx.ownerId, text);
        await clearPending(ctx);
        const warnings = skill.warnings.length ? skill.warnings.map((w) => `• ${escapeHtml(w)}`).join('\n') : '';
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
          return true;
        }
        throw error;
      }
      return true;
    }
    case 'project_new': {
      let name: string;
      try {
        name = validateProjectName(raw);
      } catch (error) {
        await sendHtml(ctx, error instanceof Error ? htmlEscape(error.message) : tr(ctx, 'cmd.error', { reason: 'invalid name' }));
        return true;
      }
      let project;
      try {
        project = await createProject(ctx.db, ctx.ownerId, { name });
      } catch (error) {
        await sendHtml(ctx, tr(ctx, 'cmd.error', { reason: escapeHtml(safeErrorText(error, ctxSecrets(ctx), 240)) }));
        return true;
      }
      await updateSettings(ctx.db, String(ctx.chatId), { active_project_id: project.id });
      ctx.settings.active_project_id = project.id;
      const { session } = await ensureSession(ctx);
      await updateSession(ctx.db, ctx.ownerId, session.id, { project_id: project.id });
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'proj.created', { name: htmlEscape(project.name) }));
      return true;
    }
    default: {
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'cmd.flow.expired'));
      return true;
    }
  }
}

/** Handles `/skip` (also reachable through the Skip button). Returns false when nothing skippable is pending. */
export async function handleSkip(ctx: TgCtx): Promise<boolean> {
  const pending = pendingOf(ctx.settings);
  if (!pending) {
    if (ctx.settings.pending_state) await clearPending(ctx);
    return false;
  }
  if (pending.kind === 'provider_add') {
    const draft = pending as ProviderDraft;
    const ok = await skipProviderAdd(ctx, draft);
    if (ok) {
      const nextStep = String((pendingOf(ctx.settings) as ProviderDraft | null)?.step ?? draft.step);
      // When the flow was finished, finishProviderAdd already replied and cleared the pending state.
      if (ctx.settings.pending_state) await sendStep(ctx, nextStep);
    }
    return ok;
  }
  if (pending.kind === 'apikey') {
    const providerId = String(pending.providerId ?? '');
    const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
    await clearPending(ctx);
    if (!provider) {
      await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(providerId) }));
      return true;
    }
    await updateProvider(ctx.db, ctx.ownerId, provider.id, { api_key_enc: null });
    await sendHtml(ctx, tr(ctx, 'flow.apikey_cleared', { name: htmlEscape(provider.name) }));
    return true;
  }
  if (pending.kind === 'skill_new') {
    return skipSkillNew(ctx, pending as SkillNewDraft);
  }
  if (pending.kind === 'mcp_add') {
    return skipMcpAdd(ctx, pending as McpAddDraft);
  }
  return false;
}

/** Clears any pending input flow. Used by `/cancel` and the Cancel button. */
export async function abortFlow(ctx: TgCtx): Promise<boolean> {
  if (!ctx.settings.pending_state) return false;
  await clearPending(ctx);
  return true;
}

export function pendingModelOptions(models: string[]): string[] {
  return models.slice(0, 30);
}

export { parseJson, nowIso };
