import { clip, titleFromText } from '../core/text.js';
import { parseJson } from '../core/db.js';
import { BudgetExceededError } from '../core/budget.js';
import { configStatus } from '../env.js';
import { safeErrorText } from '../core/redact.js';
import { extractTarGz, TarError } from '../core/tar.js';
import { validateCustomHeaders, type ResolvedProvider } from '../providers/types.js';
import { listProviderModels as fetchProviderModels } from '../providers/registry.js';
import {
  createSession,
  getAgent,
  getProject,
  getSession,
  getActiveRunForSession,
  agentSkills,
  agentTools,
  listActiveRunsForOwner,
  listAgents,
  listModels,
  listProviders,
  listSessions,
  setActiveSession,
  setDefaultProvider,
  updateAgent,
  updateRun,
  updateSession,
  updateSettings,
} from '../db/repo.js';
import type { AgentRow, ProjectRow, ProviderRow, SessionRow, SkillRow } from '../db/types.js';
import { TOOL_NAMES, SKILL_META_TOOLS } from '../tools/names.js';
import { TOOL_MAP } from '../tools/registry.js';
import {
  clearMemories,
  deleteMemory,
  listMemories,
  saveMemory,
  searchMemories,
} from '../memory/service.js';
import {
  deleteSkill,
  describeSkillSource,
  findSkillBySlugOrName,
  getSkill,
  installFromGitHub,
  installSkillFromUrl,
  listSkills,
  rowFiles,
  rowTools,
  rowTriggers,
  setSkillFlag,
  SkillError,
  updateSkill,
} from '../skills/manager.js';
import {
  bulkImportFiles,
  createProject,
  deleteProject,
  findProject,
  getFileRow,
  getLatestChangeForPath,
  getChange,
  listChanges,
  listFileRows,
  listProjects,
  normalizeProjectPath,
  projectStats,
  searchFiles,
  WorkspaceError,
} from '../workspace/service.js';
import { GitHubClient, GitHubError } from '../services/github.js';
import {
  deleteMcpServer,
  getMcpServer,
  listMcpServers,
  parseMcpTools,
  refreshMcpServer,
  setMcpServerEnabled,
} from '../mcp/servers.js';
import {
  base64ToBytes,
  deleteMediaFile,
  getMediaMeta,
  getMediaWithData,
  listMediaFiles,
} from '../media/store.js';
import { MAX_MEDIA_BYTES } from '../media/extract.js';
import { computeSkillState, parseSessionActiveSkills, skillAllowedForAgent } from '../agent/skillContext.js';
import { runSlice } from '../agent/engine.js';
import { runSweep } from '../agent/sweeper.js';
import type { InlineKeyboard, TelegramButton } from './api.js';
import { escapeHtml } from './format.js';
import type { Lang } from './i18n.js';
import { quickKeyboard, confirmKeyboard, closeKeyboard, btn } from './keyboards.js';
import {
  clearPending,
  ctxSecrets,
  editHtml,
  ensureSession,
  errorHtml,
  htmlEscape,
  pendingOf,
  sendError,
  sendHtml,
  setPending,
  tr,
  type TgCtx,
} from './context.js';
import {
  abortFlow,
  findProviderByQuery,
  protocolLabel,
  startMcpAdd,
  startProviderAdd,
  startSkillNew,
} from './flows.js';

/* ================================================================ small helpers */

export async function githubTokenOf(ctx: TgCtx): Promise<string | null> {
  const enc = await ctx.db.first<{ value_enc: string }>('SELECT value_enc FROM secrets WHERE owner_id = ? AND name = ?', ctx.ownerId, 'github_token');
  if (!enc?.value_enc) return null;
  return ctx.box.open(enc.value_enc);
}

export async function resolvedProviderOf(ctx: TgCtx, row: ProviderRow): Promise<ResolvedProvider> {
  const apiKey = row.api_key_enc ? await ctx.box.open(row.api_key_enc) : null;
  let headers: Record<string, string> = {};
  if (row.headers_enc) {
    const rawHeaders = await ctx.box.open(row.headers_enc);
    const parsed = parseJson<unknown>(rawHeaders, {});
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
  }
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseUrl: row.base_url,
    apiKey,
    headers,
    defaultModel: row.default_model,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
  };
}

export async function activeSessionOf(ctx: TgCtx): Promise<SessionRow | null> {
  if (!ctx.settings.active_session_id) return null;
  return getSession(ctx.db, ctx.ownerId, ctx.settings.active_session_id);
}

export async function activeProjectOf(ctx: TgCtx): Promise<ProjectRow | null> {
  if (!ctx.settings.active_project_id) return null;
  return getProject(ctx.db, ctx.ownerId, ctx.settings.active_project_id);
}

async function setActiveProject(ctx: TgCtx, projectId: string): Promise<SessionRow> {
  await updateSettings(ctx.db, String(ctx.chatId), { active_project_id: projectId });
  ctx.settings.active_project_id = projectId;
  const { session } = await ensureSession(ctx);
  if (session.project_id !== projectId) {
    await updateSession(ctx.db, ctx.ownerId, session.id, { project_id: projectId });
    session.project_id = projectId;
  }
  return session;
}

async function markSessionAgent(ctx: TgCtx, session: SessionRow, agentId: string): Promise<void> {
  if (session.agent_id !== agentId) {
    await updateSession(ctx.db, ctx.ownerId, session.id, { agent_id: agentId });
    session.agent_id = agentId;
  }
  if (ctx.settings.active_agent_id !== agentId) {
    await updateSettings(ctx.db, String(ctx.chatId), { active_agent_id: agentId });
    ctx.settings.active_agent_id = agentId;
  }
}

function pct(value: number, digits = 1): string {
  return `${Number(value.toFixed(digits))}`;
}

/* ================================================================ /start /help */

export async function sendStart(ctx: TgCtx): Promise<void> {
  await sendHtml(ctx, tr(ctx, 'start.text'), { replyMarkup: quickKeyboard(ctx.lang) });
}

export async function sendHelp(ctx: TgCtx): Promise<void> {
  await sendHtml(ctx, tr(ctx, 'help.text'), { replyMarkup: quickKeyboard(ctx.lang) });
}

/* ================================================================ /cancel /new */

export async function cancelCurrent(ctx: TgCtx): Promise<void> {
  let hadFlow = false;
  if (ctx.settings.pending_state) {
    hadFlow = await abortFlow(ctx);
  }
  let run = null;
  const session = await activeSessionOf(ctx);
  if (session) run = await getActiveRunForSession(ctx.db, session.id);
  if (!run) {
    // Fallback: only cancel a run started from this chat, so a shared workspace
    // with multiple accounts does not cancel someone else's unrelated task.
    const active = await listActiveRunsForOwner(ctx.db, ctx.ownerId);
    run = active.find((r) => String(r.chat_id) === String(ctx.chatId)) ?? null;
  }
  if (!run) {
    await sendHtml(ctx, tr(ctx, hadFlow ? 'cancel.flow' : 'cancel.none'));
    return;
  }
  await updateRun(ctx.db, run.id, { cancel_requested: 1 });
  await sendHtml(ctx, tr(ctx, 'cancel.requested'));
  if (run.status === 'queued' || run.status === 'waiting_approval') {
    if (ctx.budget.canAfford(10)) {
      try {
        await runSlice({ env: ctx.env, cfg: ctx.cfg, budget: ctx.budget, box: ctx.box, mode: 'webhook' }, run.id);
      } catch {
        /* cron will finish the cancellation */
      }
    }
  }
}

export async function startNewSession(ctx: TgCtx, titleArg?: string): Promise<void> {
  const current = await activeSessionOf(ctx);
  if (current) {
    const active = await getActiveRunForSession(ctx.db, current.id);
    if (active) {
      await sendHtml(ctx, tr(ctx, 'eng.busy'));
      return;
    }
  }
  const title = clip((titleArg ?? '').replace(/\s+/g, ' ').trim() || tr(ctx, 'sess.default_title'), 60);
  const session = await createSession(ctx.db, ctx.ownerId, {
    title,
    agent_id: ctx.settings.active_agent_id || 'general',
    project_id: ctx.settings.active_project_id ?? null,
  });
  await setActiveSession(ctx.db, String(ctx.chatId), session.id);
  ctx.settings.active_session_id = session.id;
  await sendHtml(ctx, tr(ctx, 'sess.new_created', { title: htmlEscape(title) }));
}

/* ================================================================ /status */

export async function showStatus(ctx: TgCtx, messageId?: number): Promise<void> {
  const providers = await listProviders(ctx.db, ctx.ownerId);
  const defaultProvider = providers.find((p) => p.enabled === 1) ?? null;
  const session = await activeSessionOf(ctx);
  const agentId = session?.agent_id ?? ctx.settings.active_agent_id ?? 'general';
  const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
  const project = await activeProjectOf(ctx);
  let run = null;
  if (session) run = await getActiveRunForSession(ctx.db, session.id);
  if (!run) {
    const active = await listActiveRunsForOwner(ctx.db, ctx.ownerId);
    run = active[0] ?? null;
  }
  const skills = await listSkills(ctx.db, ctx.ownerId);
  const githubEnc = await ctx.db.first<{ value_enc: string }>('SELECT value_enc FROM secrets WHERE owner_id = ? AND name = ?', ctx.ownerId, 'github_token');
  const memCount = await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE owner_id = ?', ctx.ownerId);

  const lines: string[] = [];
  lines.push(tr(ctx, 'status.title'));
  lines.push('');
  lines.push(`<b>${tr(ctx, 'status.config')}</b>`);
  const status = configStatus(ctx.env);
  const cfgList = Object.entries(status)
    .map(([name, ok]) => `${name} ${ok ? '✅' : '❌'}`)
    .join(' · ');
  lines.push(tr(ctx, 'status.secrets', { list: htmlEscape(cfgList) }));
  lines.push('');

  lines.push(tr(ctx, 'status.agent', { agent: htmlEscape(agent?.name ?? agentId), lang: htmlEscape(ctx.lang === 'fa' ? 'فارسی' : 'English') }));
  lines.push(
    tr(ctx, 'status.providers', {
      count: providers.length,
      default: htmlEscape(defaultProvider?.name ?? tr(ctx, 'misc.none')),
    }),
  );
  // Effective model resolution mirrors the engine: session -> agent -> provider default.
  const effProvider =
    (session?.provider_id ? providers.find((p) => p.id === session.provider_id) : null) ??
    (agent?.provider_id ? providers.find((p) => p.id === agent.provider_id) : null) ??
    defaultProvider;
  const effModel = session?.model_id ?? agent?.model_id ?? effProvider?.default_model ?? null;
  if (effModel) {
    lines.push(tr(ctx, 'status.model', { model: htmlEscape(effModel), provider: htmlEscape(effProvider?.name ?? '?') }));
  } else {
    lines.push(tr(ctx, 'status.model_none'));
  }
  if (session) {
    lines.push(tr(ctx, 'status.session', { title: htmlEscape(clip(session.title, 40)), id: htmlEscape(session.id), count: session.message_count }));
  } else {
    lines.push(tr(ctx, 'sess.no_current'));
  }
  lines.push(
    project
      ? tr(ctx, 'status.project', { project: htmlEscape(project.name) })
      : tr(ctx, 'status.project', { project: tr(ctx, 'misc.none') }),
  );
  if (run) {
    lines.push(tr(ctx, 'status.run', { status: htmlEscape(run.status), step: run.step_count, max: run.max_steps }));
  } else {
    lines.push(tr(ctx, 'status.run_none'));
  }
  const activeSkills = session ? parseSessionActiveSkills(session).filter((id) => skills.some((s) => s.id === id && s.enabled === 1)) : [];
  lines.push(
    tr(ctx, 'status.skills', {
      enabled: skills.filter((s) => s.enabled === 1).length,
      total: skills.length,
      active: activeSkills.length,
    }),
  );
  lines.push(tr(ctx, 'status.github', { state: githubEnc?.value_enc ? tr(ctx, 'status.github_set') : tr(ctx, 'status.github_unset') }));
  lines.push(tr(ctx, 'status.memory', { count: Number(memCount?.n ?? 0) }));
  lines.push(tr(ctx, 'status.usage', { used: ctx.budget.used, queries: ctx.db.queries }));
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: closeKeyboard(ctx.lang) });
  else await sendHtml(ctx, html, { replyMarkup: closeKeyboard(ctx.lang) });
}

/* ================================================================ /settings */

export async function showSettingsMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const githubEnc = await ctx.db.first<{ value_enc: string }>('SELECT value_enc FROM secrets WHERE owner_id = ? AND name = ?', ctx.ownerId, 'github_token');
  const hasToken = Boolean(githubEnc?.value_enc);
  const lines = [
    tr(ctx, 'set.title'),
    '',
    tr(ctx, 'set.lang', { lang: htmlEscape(ctx.lang === 'fa' ? 'فارسی' : 'English') }),
    '',
    tr(ctx, 'set.github', {
      state: hasToken ? tr(ctx, 'set.github_set') : tr(ctx, 'set.github_unset'),
      note: hasToken ? tr(ctx, 'set.github_note_set') : tr(ctx, 'set.github_note_unset'),
    }),
    '',
    tr(ctx, 'set.menu'),
  ];
  const keyboard: InlineKeyboard = {
    inline_keyboard: [
      [btn('English', 'sl:en'), btn('فارسی', 'sl:fa')],
      [btn(tr(ctx, 'btn.set_token'), 'sg:set'), btn(tr(ctx, 'btn.remove_token'), 'sg:del')],
      [btn(tr(ctx, 'btn.providers'), 'qa:providers'), btn(tr(ctx, 'btn.close'), 'qa:close')],
    ],
  };
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: keyboard });
  else await sendHtml(ctx, html, { replyMarkup: keyboard });
}

/* ================================================================ providers */

export async function showProviders(ctx: TgCtx, messageId?: number): Promise<void> {
  const providers = await listProviders(ctx.db, ctx.ownerId);
  const lang = ctx.lang;
  if (!providers.length) {
    const html = `${tr(ctx, 'prov.title')}\n\n${tr(ctx, 'prov.empty')}`;
    const keyboard: InlineKeyboard = {
      inline_keyboard: [[btn(tr(ctx, 'btn.add_provider'), 'pa:add')], [btn(tr(ctx, 'btn.close'), 'qa:close')]],
    };
    if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: keyboard });
    else await sendHtml(ctx, html, { replyMarkup: keyboard });
    return;
  }
  const lines: string[] = [tr(ctx, 'prov.title'), ''];
  const rows: TelegramButton[][] = [];
  for (const p of providers.slice(0, 8)) {
    const flags = [p.is_default === 1 ? '⭐' : '', p.enabled === 1 ? '' : '⛔'].filter(Boolean).join(' ');
    lines.push(
      `• <b>${htmlEscape(p.name)}</b> ${flags} — <code>${htmlEscape(p.id)}</code> · ${htmlEscape(protocolLabel(lang, p.protocol))}\n` +
        `  <code>${htmlEscape(clip(p.base_url, 90))}</code>\n` +
        `  model: ${p.default_model ? `<code>${htmlEscape(p.default_model)}</code>` : '—'} · key: ${p.api_key_enc ? '🔑' : '—'} · headers: ${p.headers_enc ? '✅' : '—'} · temp: ${p.temperature ?? 0.4} · max tokens: ${p.max_tokens ?? 2048}`,
    );
    const row: TelegramButton[] = [btn(tr(ctx, 'btn.test'), `pt:${p.id}`)];
    if (p.is_default !== 1) row.push(btn(tr(ctx, 'btn.set_default'), `pd:${p.id}`));
    row.push(btn(tr(ctx, 'btn.delete'), `px:${p.id}`));
    rows.push(row);
  }
  if (providers.length > 8) lines.push(`… +${providers.length - 8}`);
  lines.push('', tr(ctx, 'prov.list_footer'));
  rows.push([btn(tr(ctx, 'btn.add_provider'), 'pa:add'), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function testProvider(ctx: TgCtx, row: ProviderRow): Promise<void> {
  let apiKey: string | null = null;
  try {
    if (row.api_key_enc) {
      apiKey = await ctx.box.open(row.api_key_enc);
      if (apiKey === null) {
        await sendHtml(ctx, tr(ctx, 'prov.test_fail', { name: htmlEscape(row.name), reason: htmlEscape('saved API key could not be decrypted; re-enter it with /apikey') }));
        return;
      }
    }
    const resolved: ResolvedProvider = {
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      baseUrl: row.base_url,
      apiKey,
      headers: {},
      defaultModel: row.default_model,
      temperature: row.temperature,
      maxTokens: row.max_tokens,
    };
    if (row.headers_enc) {
      const rawHeaders = await ctx.box.open(row.headers_enc);
      const parsed = parseJson<unknown>(rawHeaders, {});
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === 'string') resolved.headers[k] = v;
      }
    }
    ctx.budget.spend(1, 'provider.test');
    const ids = await fetchProviderModels(resolved, { timeoutMs: 12_000, secrets: [apiKey] });
    const sample = ids.length ? ` (${ids.slice(0, 3).map((m) => htmlEscape(m)).join(', ')}${ids.length > 3 ? '…' : ''})` : '';
    await sendHtml(ctx, tr(ctx, 'prov.test_ok', { name: htmlEscape(row.name), count: ids.length, sample }));
  } catch (error) {
    const reason = escapeHtml(safeErrorText(error, [apiKey, ...ctxSecrets(ctx)], 240));
    await sendHtml(ctx, tr(ctx, 'prov.test_fail', { name: htmlEscape(row.name), reason }));
  }
}

export async function handleProviderCommand(ctx: TgCtx, args: string): Promise<void> {
  const first = args.split(/\s+/)[0]?.toLowerCase() ?? '';
  const rest = args.slice(first.length).trim();
  if (!first || first === 'list') {
    await showProviders(ctx);
    return;
  }
  if (first === 'add' || first === 'new') {
    await startProviderAdd(ctx);
    return;
  }
  if (first === 'default' || first === 'use') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'prov.list_footer'));
      return;
    }
    const row = await findProviderByQuery(ctx, rest);
    if (!row) {
      await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(rest) }));
      return;
    }
    await setDefaultProvider(ctx.db, ctx.ownerId, row.id);
    await sendHtml(ctx, tr(ctx, 'prov.default_set', { name: htmlEscape(row.name) }));
    return;
  }
  if (first === 'remove' || first === 'delete') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'prov.list_footer'));
      return;
    }
    const row = await findProviderByQuery(ctx, rest);
    if (!row) {
      await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(rest) }));
      return;
    }
    await sendHtml(ctx, tr(ctx, 'prov.delete_confirm', { name: htmlEscape(row.name) }), {
      replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `pdx:${row.id}`),
    });
    return;
  }
  if (first === 'test') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'prov.list_footer'));
      return;
    }
    const row = await findProviderByQuery(ctx, rest);
    if (!row) {
      await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(rest) }));
      return;
    }
    await testProvider(ctx, row);
    return;
  }
  await sendHtml(ctx, tr(ctx, 'prov.list_footer'));
}

/* ================================================================ /model */

export async function showModelMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const providers = (await listProviders(ctx.db, ctx.ownerId)).filter((p) => p.enabled === 1);
  if (!providers.length) {
    await sendHtml(ctx, tr(ctx, 'model.no_providers'));
    return;
  }
  const { session } = await ensureSession(ctx);
  const agent = (await getAgent(ctx.db, ctx.ownerId, session.agent_id)) ?? (await getAgent(ctx.db, ctx.ownerId, 'general'));
  const defaultProvider = providers.find((p) => p.is_default === 1) ?? providers[0] ?? null;
  const sessionProvider = session.provider_id ? providers.find((p) => p.id === session.provider_id) ?? null : null;
  const agentProvider = agent?.provider_id ? providers.find((p) => p.id === agent.provider_id) ?? null : null;
  const effProvider = sessionProvider ?? agentProvider ?? defaultProvider;
  const effModel = session.model_id ?? agent?.model_id ?? effProvider?.default_model ?? null;
  const currentLine = !effModel
    ? tr(ctx, 'model.current_none')
    : tr(ctx, session.model_id ? 'model.current' : 'model.current_inherited', {
        model: htmlEscape(effModel),
        provider: htmlEscape(effProvider?.name ?? '?'),
      });
  const lines: string[] = [tr(ctx, 'model.title'), currentLine, '', tr(ctx, 'model.pick_provider')];
  const rows: TelegramButton[][] = [];
  for (let i = 0; i < providers.length; i += 2) {
    rows.push(
      providers.slice(i, i + 2).map((p) => btn(`${p.is_default === 1 ? '⭐ ' : ''}${clip(p.name, 26)}`, `mp:${p.id}`)),
    );
  }
  const models = await listModels(ctx.db, ctx.ownerId);
  const byId = new Map(providers.map((p) => [p.id, p]));
  const usable = models.filter((m) => byId.has(m.provider_id)).slice(0, 8);
  if (usable.length) {
    for (let i = 0; i < usable.length; i += 2) {
      rows.push(
        usable.slice(i, i + 2).map((m) => btn(`🕘 ${clip(m.model_id, 28)}`, `mm:${m.id}`)),
      );
    }
  }
  rows.push([btn(tr(ctx, 'btn.custom_model'), 'mc:pick'), btn(tr(ctx, 'btn.reset_model'), 'mrst')]);
  rows.push([btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function startCustomModel(
  ctx: TgCtx,
  provider: ProviderRow,
  target: 'session' | 'agent',
  agentId?: string,
): Promise<void> {
  await setPending(ctx, {
    kind: 'model_custom',
    providerId: provider.id,
    target,
    ...(agentId ? { agentId } : {}),
  });
  await sendHtml(ctx, tr(ctx, 'model.asking_custom', { name: htmlEscape(provider.name) }), {
    replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] },
  });
}

export async function fetchModelsAndShow(
  ctx: TgCtx,
  provider: ProviderRow,
  target: 'session' | 'agent',
  agentId: string | undefined,
  messageId?: number,
): Promise<void> {
  let resolved: ResolvedProvider;
  try {
    resolved = await resolvedProviderOf(ctx, provider);
  } catch (error) {
    await sendError(ctx, error);
    return;
  }
  let ids: string[];
  try {
    ctx.budget.spend(1, 'provider.models');
    ids = await fetchProviderModels(resolved, { timeoutMs: 12_000, secrets: [resolved.apiKey, ...ctxSecrets(ctx)] });
  } catch (error) {
    const reason = escapeHtml(safeErrorText(error, [resolved.apiKey, ...ctxSecrets(ctx)], 240));
    const html = tr(ctx, 'model.fetch_failed', { reason });
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
    return;
  }
  if (!ids.length) {
    const html = tr(ctx, 'model.fetch_empty', { name: htmlEscape(provider.name) });
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
    return;
  }
  await setPending(ctx, {
    kind: 'model_pick',
    providerId: provider.id,
    models: ids.slice(0, 30),
    target,
    ...(agentId ? { agentId } : {}),
  });
  const rows: TelegramButton[][] = [];
  const shown = ids.slice(0, 30);
  for (let i = 0; i < shown.length; i += 2) {
    rows.push(shown.slice(i, i + 2).map((m, j) => btn(clip(m, 28), `mi:${i + j}`)));
  }
  if (target === 'agent' && agentId) {
    rows.push([btn(tr(ctx, 'btn.custom_model'), `ac:${agentId}:${provider.id}`)]);
  } else {
    rows.push([btn(tr(ctx, 'btn.custom_model'), `mt:${provider.id}`)]);
  }
  rows.push([btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = tr(ctx, 'model.fetched', { name: htmlEscape(provider.name), count: ids.length });
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

/* ================================================================ /agent */

export async function showAgentMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const agents = await listAgents(ctx.db, ctx.ownerId);
  const session = await activeSessionOf(ctx);
  const currentId = session?.agent_id ?? ctx.settings.active_agent_id ?? 'general';
  const current = agents.find((a) => a.id === currentId) ?? agents.find((a) => a.id === 'general') ?? agents[0];
  const lines = [
    tr(ctx, 'agent.title'),
    tr(ctx, 'agent.current', { name: htmlEscape(current?.name ?? currentId) }),
    '',
    tr(ctx, 'agent.hint'),
  ];
  const rows: TelegramButton[][] = [];
  for (const a of agents) {
    rows.push([btn(`${a.id === currentId ? '✅ ' : ''}${a.name} — ${clip(a.description, 46)}`, `ag:${a.id}`)]);
  }
  if (current) rows.push([btn(tr(ctx, 'btn.edit'), `ae:${current.id}`), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  else rows.push([btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function switchAgent(ctx: TgCtx, agentId: string, messageId?: number): Promise<void> {
  const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
  const respond = async (html: string) => {
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
  };
  if (!agent) {
    await respond(tr(ctx, 'agent.pick_agent_first'));
    return;
  }
  const session = await activeSessionOf(ctx);
  if (session) {
    const active = await getActiveRunForSession(ctx.db, session.id);
    if (active) {
      await respond(tr(ctx, 'agent.busy'));
      return;
    }
    await markSessionAgent(ctx, session, agent.id);
  } else {
    await updateSettings(ctx.db, String(ctx.chatId), { active_agent_id: agent.id });
    ctx.settings.active_agent_id = agent.id;
  }
  await respond(tr(ctx, 'agent.switched', { name: htmlEscape(agent.name) }));
}

export async function showAgentEditor(ctx: TgCtx, agentId: string, messageId?: number): Promise<void> {
  const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
  if (!agent) {
    await sendHtml(ctx, tr(ctx, 'agent.pick_agent_first'));
    return;
  }
  const tools = agentTools(agent);
  const skills = agentSkills(agent);
  const skillText = skills === '*' ? tr(ctx, 'misc.all') : skills.length ? skills.map(htmlEscape).join(', ') : tr(ctx, 'misc.none');
  const html = [
    tr(ctx, 'agent.edit_title', { name: htmlEscape(agent.name) }),
    '',
    tr(ctx, 'agent.menu', {
      name: htmlEscape(agent.name),
      description: htmlEscape(agent.description),
      toolCount: tools.length,
      skills: skillText,
    }),
  ].join('\n');
  const rows: TelegramButton[][] = [
    [btn(tr(ctx, 'btn.edit_prompt'), `ai:${agent.id}`), btn(tr(ctx, 'btn.edit_tools'), `at:${agent.id}`)],
    [btn(tr(ctx, 'btn.edit_model'), `am:${agent.id}`)],
    [btn(tr(ctx, 'btn.reset_agent'), `ar:${agent.id}`)],
    [btn(tr(ctx, 'btn.back'), 'qa:agent'), btn(tr(ctx, 'btn.close'), 'qa:close')],
  ];
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function showAgentTools(ctx: TgCtx, agentId: string, messageId?: number): Promise<void> {
  const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
  if (!agent) {
    await sendHtml(ctx, tr(ctx, 'agent.pick_agent_first'));
    return;
  }
  const tools = new Set(agentTools(agent));
  const lines = [tr(ctx, 'agent.tools_title', { name: htmlEscape(agent.name), enabled: tools.size, total: TOOL_NAMES.length })];
  const rows: TelegramButton[][] = [];
  for (let i = 0; i < TOOL_NAMES.length; i += 2) {
    rows.push(
      TOOL_NAMES.slice(i, i + 2).map((name) =>
        btn(`${tools.has(name) ? '✅' : '▫️'} ${name}`, `et:${agent.id}:${name}`),
      ),
    );
  }
  rows.push([btn(tr(ctx, 'btn.back'), `ae:${agent.id}`), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function showAgentModelProviders(ctx: TgCtx, agentId: string, messageId?: number): Promise<void> {
  const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
  if (!agent) {
    await sendHtml(ctx, tr(ctx, 'agent.pick_agent_first'));
    return;
  }
  const providers = (await listProviders(ctx.db, ctx.ownerId)).filter((p) => p.enabled === 1);
  if (!providers.length) {
    await sendHtml(ctx, tr(ctx, 'model.no_providers'));
    return;
  }
  const lines = [tr(ctx, 'agent.choose_model_provider', { name: htmlEscape(agent.name) }), ''];
  if (agent.model_id) lines.push(`${tr(ctx, 'status.model', { model: htmlEscape(agent.model_id), provider: htmlEscape(providers.find((p) => p.id === agent.provider_id)?.name ?? '?') })}`, '');
  const rows: TelegramButton[][] = [];
  for (const p of providers) rows.push([btn(`${p.is_default === 1 ? '⭐ ' : ''}${p.name}`, `ap:${agent.id}:${p.id}`)]);
  const extra: TelegramButton[] = [];
  if (agent.model_id) extra.push(btn(tr(ctx, 'btn.reset_model'), `amr:${agent.id}`));
  extra.push(btn(tr(ctx, 'btn.back'), `ae:${agent.id}`));
  rows.push(extra);
  const html = lines.join('\n').trimEnd();
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function handleAgentCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  if (!raw) {
    await showAgentMenu(ctx);
    return;
  }
  const lower = raw.toLowerCase();
  if (lower === 'edit' || lower.startsWith('edit ')) {
    const idArg = raw.slice(4).trim();
    const agentId = idArg || (await activeSessionOf(ctx))?.agent_id || ctx.settings.active_agent_id || 'general';
    await showAgentEditor(ctx, agentId);
    return;
  }
  const agents = await listAgents(ctx.db, ctx.ownerId);
  const q = lower;
  const found =
    agents.find((a) => a.id === q) ??
    agents.find((a) => a.name.toLowerCase() === q) ??
    agents.find((a) => a.name.toLowerCase().includes(q));
  if (found) {
    await switchAgent(ctx, found.id);
    return;
  }
  await showAgentMenu(ctx);
}

/* ================================================================ /tools */

export async function showTools(ctx: TgCtx, messageId?: number): Promise<void> {
  const session = await activeSessionOf(ctx);
  const agentId = session?.agent_id ?? ctx.settings.active_agent_id ?? 'general';
  const agent = (await getAgent(ctx.db, ctx.ownerId, agentId)) ?? (await getAgent(ctx.db, ctx.ownerId, 'general'));
  if (!agent) {
    const empty = tr(ctx, 'tools.empty');
    if (messageId != null) await editHtml(ctx, messageId, empty);
    else await sendHtml(ctx, empty);
    return;
  }
  const skills = await listSkills(ctx.db, ctx.ownerId);
  const skillState = computeSkillState({
    agent,
    agentToolNames: agentTools(agent),
    sessionActiveSkills: session ? parseSessionActiveSkills(session) : [],
    runLoadedSkills: [],
    skills,
    autoMatched: [],
  });
  const groups = new Map<string, string[]>();
  for (const name of skillState.effectiveTools) {
    const def = TOOL_MAP.get(name);
    if (!def) continue;
    const list = groups.get(def.group) ?? [];
    list.push(name);
    groups.set(def.group, list);
  }
  const lines: string[] = [tr(ctx, 'tools.title', { agent: htmlEscape(agent.name) }), ''];
  if (!groups.size) {
    lines.push(tr(ctx, 'tools.empty'));
  } else {
    for (const [group, names] of groups) {
      lines.push(`<b>${htmlEscape(group)}</b> (${names.length}): ${names.map((n) => `<code>${htmlEscape(n)}</code>`).join(', ')}`);
    }
  }
  lines.push('');
  if (skillState.restricting.length) {
    const names = skillState.restricting.map((s) => `<code>${htmlEscape(s.id)}</code>`).join(', ');
    lines.push(
      `🧩 ${tr(ctx, 'tools.restricted', {
        skills: names,
        enabled: skillState.effectiveTools.length,
        total: agentTools(agent).length,
      })}`,
    );
  } else {
    lines.push(`🧩 ${htmlEscape(tr(ctx, 'skill.tools_none'))}`);
  }
  lines.push('', tr(ctx, 'tools.footer'));
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: closeKeyboard(ctx.lang) });
  else await sendHtml(ctx, html, { replyMarkup: closeKeyboard(ctx.lang) });
}

/* ================================================================ /skills, /skill */

function skillBadges(skill: SkillRow, activeInChat: boolean): string {
  return `${skill.enabled === 1 ? '✅' : '⛔'}${activeInChat ? ' 📌' : ''}`;
}

function skillToolText(ctx: TgCtx, skill: SkillRow): string {
  const tools = rowTools(skill);
  return tools === null ? tr(ctx, 'skill.tools_none') : tools.length ? tools.join(', ') : '—';
}

export async function showSkillsMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const skills = await listSkills(ctx.db, ctx.ownerId);
  if (!skills.length) {
    await sendHtml(ctx, tr(ctx, 'skills.empty'));
    return;
  }
  const session = await activeSessionOf(ctx);
  const activeSet = new Set(session ? parseSessionActiveSkills(session) : []);
  const lines = [tr(ctx, 'skills.title'), tr(ctx, 'skills.hint'), ''];
  for (const s of skills.slice(0, 24)) {
    lines.push(`${skillBadges(s, activeSet.has(s.id))} <b>${htmlEscape(s.id)}</b> — ${htmlEscape(clip(s.description, 110))}`);
  }
  const rows: TelegramButton[][] = [];
  const shown = skills.slice(0, 24);
  for (let i = 0; i < shown.length; i += 2) {
    rows.push(
      shown.slice(i, i + 2).map((s) => btn(`${skillBadges(s, activeSet.has(s.id))} ${clip(s.name || s.id, 26)}`, `ki:${s.id}`)),
    );
  }
  rows.push([btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function showSkillDetail(ctx: TgCtx, skillId: string, messageId?: number): Promise<void> {
  if (skillId === 'list') {
    await showSkillsMenu(ctx, messageId);
    return;
  }
  const skill = await getSkill(ctx.db, ctx.ownerId, skillId);
  if (!skill) {
    const html = tr(ctx, 'skill.not_found', { name: htmlEscape(skillId) });
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
    return;
  }
  const session = await activeSessionOf(ctx);
  const activeSet = new Set(session ? parseSessionActiveSkills(session) : []);
  const inChat = activeSet.has(skill.id);
  const files = rowFiles(skill).map((f) => f.path);
  const tools = rowTools(skill);
  const html = tr(ctx, 'skill.detail', {
    name: htmlEscape(skill.name),
    version: skill.version ? ` v${htmlEscape(skill.version)}` : '',
    description: htmlEscape(clip(skill.description, 400)),
    enabled: skill.enabled === 1 ? '✅' : '⛔',
    auto: skill.auto_activate === 1 ? 'ON' : 'OFF',
    used: inChat ? '📌' : '—',
    source: htmlEscape(describeSkillSource(skill)),
    triggers: rowTriggers(skill).length ? rowTriggers(skill).map(htmlEscape).join(', ') : '—',
    tools: tools === null ? htmlEscape(tr(ctx, 'skill.tools_none')) : tools.length ? tools.map(htmlEscape).join(', ') : '—',
    files: files.length ? files.map(htmlEscape).join(', ') : '—',
  });
  const rows: TelegramButton[][] = [
    [
      btn(skill.enabled === 1 ? tr(ctx, 'btn.disable') : tr(ctx, 'btn.enable'), `kt:${skill.id}`),
      btn(inChat ? tr(ctx, 'btn.unuse') : tr(ctx, 'btn.use'), `ks:${skill.id}`),
    ],
    [btn(skill.auto_activate === 1 ? tr(ctx, 'btn.auto_on') : tr(ctx, 'btn.auto_off'), `ka:${skill.id}`)],
    [btn(tr(ctx, 'btn.update'), `ku:${skill.id}`), btn(tr(ctx, 'btn.delete'), `kx:${skill.id}`)],
    [btn(tr(ctx, 'btn.back'), 'ki:list'), btn(tr(ctx, 'btn.close'), 'qa:close')],
  ];
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

async function toggleSessionSkill(ctx: TgCtx, skill: SkillRow, active: boolean): Promise<string> {
  if (active && skill.enabled !== 1) return tr(ctx, 'cmd.error', { reason: htmlEscape(`Skill "${skill.id}" is disabled. Enable it first.`) });
  const { session } = await ensureSession(ctx);
  const current = parseSessionActiveSkills(session);
  const next = active ? Array.from(new Set([...current, skill.id])) : current.filter((id) => id !== skill.id);
  if (JSON.stringify(next) !== JSON.stringify(current)) {
    await updateSession(ctx.db, ctx.ownerId, session.id, { active_skills: JSON.stringify(next) });
  }
  return tr(ctx, active ? 'skill.used' : 'skill.unused', { name: htmlEscape(skill.id) });
}

export async function handleSkillCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  const first = (raw.split(/\s+/)[0] ?? '').toLowerCase();
  const rest = raw.slice(first.length).trim();
  if (!first || first === 'list') {
    await showSkillsMenu(ctx);
    return;
  }
  if (first === 'show' || first === 'info') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'skills.hint'));
      return;
    }
    const skill = await findSkillBySlugOrName(ctx.db, ctx.ownerId, rest);
    if (!skill) {
      await sendHtml(ctx, tr(ctx, 'skill.not_found', { name: htmlEscape(rest) }));
      return;
    }
    await showSkillDetail(ctx, skill.id);
    return;
  }
  if (first === 'enable' || first === 'disable') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'skills.hint'));
      return;
    }
    const skill = await findSkillBySlugOrName(ctx.db, ctx.ownerId, rest);
    if (!skill) {
      await sendHtml(ctx, tr(ctx, 'skill.not_found', { name: htmlEscape(rest) }));
      return;
    }
    const enable = first === 'enable';
    await setSkillFlag(ctx.db, ctx.ownerId, skill.id, 'enabled', enable);
    await sendHtml(ctx, tr(ctx, enable ? 'skill.enabled' : 'skill.disabled', { name: htmlEscape(skill.id) }));
    return;
  }
  if (first === 'use' || first === 'activate' || first === 'unuse' || first === 'deactivate') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'skills.hint'));
      return;
    }
    const skill = await findSkillBySlugOrName(ctx.db, ctx.ownerId, rest);
    if (!skill) {
      await sendHtml(ctx, tr(ctx, 'skill.not_found', { name: htmlEscape(rest) }));
      return;
    }
    const activate = first === 'use' || first === 'activate';
    const session = await activeSessionOf(ctx);
    const agentId = session?.agent_id ?? ctx.settings.active_agent_id ?? 'general';
    const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
    if (activate && agent && !skillAllowedForAgent(agent, skill.id)) {
      await sendHtml(ctx, tr(ctx, 'cmd.error', { reason: htmlEscape(`Skill "${skill.id}" is not permitted for agent "${agent.name}".`) }));
      return;
    }
    await sendHtml(ctx, await toggleSessionSkill(ctx, skill, activate));
    return;
  }
  if (first === 'install') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'skill.install_usage'));
      return;
    }
    // Direct raw SKILL.md over HTTPS (any non-GitHub host, or a github.com /raw/ link).
    const directUrl = directSkillUrl(rest);
    if (directUrl) {
      await sendHtml(ctx, tr(ctx, 'skill.installing_url', { url: htmlEscape(clip(directUrl, 200)) }));
      try {
        const result = await installSkillFromUrl({ db: ctx.db, ownerId: ctx.ownerId, url: directUrl, budget: ctx.budget });
        const s = result.skill;
        const tools = s.tools === null ? tr(ctx, 'skill.tools_none') : s.tools.join(', ') || '—';
        const warnings = s.warnings.length ? tr(ctx, 'skill.install_notes', { notes: htmlEscape(s.warnings.map((w) => `• ${w}`).join('\n')) }) : '';
        await sendHtml(
          ctx,
          tr(ctx, s.updated ? 'skill.url_updated' : 'skill.url_installed', {
            name: htmlEscape(s.name),
            url: htmlEscape(clip(result.url, 200)),
            description: htmlEscape(clip(s.description, 200)),
            tools: htmlEscape(tools),
            warnings,
          }),
        );
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          await sendHtml(ctx, errorHtml(ctx, new Error('the request budget of this update ran out — nothing was saved; send the install command again')));
          return;
        }
        await sendError(ctx, error);
      }
      return;
    }
    await sendHtml(ctx, tr(ctx, 'skill.installing', { spec: htmlEscape(clip(rest, 160)) }));
    const token = await githubTokenOf(ctx);
    try {
      const result = await installFromGitHub({
        db: ctx.db,
        cfg: ctx.cfg,
        ownerId: ctx.ownerId,
        rawSpec: rest,
        budget: ctx.budget,
        token,
      });
      const notes: string[] = [];
      for (const s of result.skills) {
        for (const w of s.warnings) notes.push(`${s.name}: ${w}`);
      }
      notes.push(...result.skipped);
      const notesText = notes.length ? tr(ctx, 'skill.install_notes', { notes: htmlEscape(notes.map((n) => `• ${n}`).join('\n')) }) : '';
      if (!result.skills.length) {
        await sendHtml(ctx, tr(ctx, 'skill.installed_none', { repo: htmlEscape(result.repo), notes: notesText }));
        return;
      }
      const list = result.skills
        .map((s) => {
          const tools = s.tools === null ? tr(ctx, 'skill.tools_none') : s.tools.join(', ') || '—';
          return `• <b>${htmlEscape(s.name)}</b> ${s.updated ? '♻️' : '🆕'} — ${htmlEscape(clip(s.description, 140))}\n  tools: ${htmlEscape(tools)} · files: ${s.fileCount}`;
        })
        .join('\n');
      await sendHtml(
        ctx,
        tr(ctx, 'skill.installed', {
          count: result.skills.length,
          repo: htmlEscape(result.repo),
          commit: htmlEscape(result.commit.slice(0, 7)),
          list,
          notes: notesText,
        }),
      );
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        await sendHtml(ctx, errorHtml(ctx, new Error('the request budget of this update ran out — nothing was saved; send the install command again')));
        return;
      }
      await sendError(ctx, error);
    }
    return;
  }
  if (first === 'update') {
    const token = await githubTokenOf(ctx);
    if (rest && rest.toLowerCase() !== 'all') {
      const skill = await findSkillBySlugOrName(ctx.db, ctx.ownerId, rest);
      if (!skill) {
        await sendHtml(ctx, tr(ctx, 'skill.not_found', { name: htmlEscape(rest) }));
        return;
      }
      try {
        const message = await updateSkill({ db: ctx.db, cfg: ctx.cfg, ownerId: ctx.ownerId, skill, budget: ctx.budget, token });
        await sendHtml(ctx, tr(ctx, 'skill.updated', { message: htmlEscape(message) }));
      } catch (error) {
        await sendError(ctx, error);
      }
      return;
    }
    const skills = (await listSkills(ctx.db, ctx.ownerId)).filter((s) => s.source === 'builtin' || s.source === 'github' || s.source === 'url');
    const lines: string[] = [];
    if (!skills.length) {
      await sendHtml(ctx, tr(ctx, 'skill.update_all_done', { lines: '—' }));
      return;
    }
    for (const skill of skills) {
      if (!ctx.budget.canAfford(8)) {
        lines.push(`• ${skill.id}: skipped (update request budget used up — run /skill update ${skill.id} again)`);
        continue;
      }
      try {
        const message = await updateSkill({ db: ctx.db, cfg: ctx.cfg, ownerId: ctx.ownerId, skill, budget: ctx.budget, token });
        lines.push(`• ${message}`);
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          lines.push(`• ${skill.id}: skipped (update request budget used up — run /skill update ${skill.id} again)`);
          break;
        }
        lines.push(`• ${skill.id}: ${safeErrorText(error, ctxSecrets(ctx), 180)}`);
      }
    }
    await sendHtml(ctx, tr(ctx, 'skill.update_all_done', { lines: htmlEscape(lines.join('\n')) }));
    return;
  }
  if (first === 'remove' || first === 'delete') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'skills.hint'));
      return;
    }
    const skill = await findSkillBySlugOrName(ctx.db, ctx.ownerId, rest);
    if (!skill) {
      await sendHtml(ctx, tr(ctx, 'skill.not_found', { name: htmlEscape(rest) }));
      return;
    }
    if (skill.source === 'builtin') {
      await sendHtml(ctx, tr(ctx, 'skill.builtin_remove_hint'));
      return;
    }
    await sendHtml(ctx, tr(ctx, 'skill.remove_confirm', { name: htmlEscape(skill.name || skill.id) }), {
      replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `kdx:${skill.id}`),
    });
    return;
  }
  if (first === 'reset') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'skills.hint'));
      return;
    }
    const skill = await findSkillBySlugOrName(ctx.db, ctx.ownerId, rest);
    if (!skill) {
      await sendHtml(ctx, tr(ctx, 'skill.not_found', { name: htmlEscape(rest) }));
      return;
    }
    if (skill.source !== 'builtin') {
      await sendHtml(ctx, tr(ctx, 'skill.builtin_remove_hint'));
      return;
    }
    const token = await githubTokenOf(ctx);
    try {
      const message = await updateSkill({ db: ctx.db, cfg: ctx.cfg, ownerId: ctx.ownerId, skill, budget: ctx.budget, token });
      await sendHtml(ctx, tr(ctx, 'skill.updated', { message: htmlEscape(message) }));
    } catch (error) {
      await sendError(ctx, error);
    }
    return;
  }
  if (first === 'new' || first === 'create' || first === 'wizard') {
    await startSkillNew(ctx);
    return;
  }
  if (first === 'manual' || first === 'add' || first === 'paste') {
    await setPending(ctx, { kind: 'skill_manual' });
    await sendHtml(ctx, tr(ctx, 'skill.manual_ask'), { replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] } });
    return;
  }
  if (first === 'upload' || first === 'file') {
    await setPending(ctx, { kind: 'skill_upload' });
    await sendHtml(ctx, tr(ctx, 'skill.upload_ask'), { replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] } });
    return;
  }
  await sendHtml(ctx, tr(ctx, 'skills.hint'));
}

/** Returns the HTTPS URL to fetch directly when `/skill install <url>` is not a GitHub repo/tree/blob URL. */
function directSkillUrl(raw: string): string | null {
  if (!/^https?:\/\//i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw; // let the installer report the invalid URL nicely
  }
  const host = url.hostname.toLowerCase();
  if (host === 'github.com' || host === 'www.github.com') {
    const rawMatch = /^\/([^/]+)\/([^/]+)\/raw\/(.+)$/.exec(url.pathname);
    if (rawMatch) return `https://raw.githubusercontent.com/${rawMatch[1]}/${rawMatch[2]}/${rawMatch[3]}`;
    return null; // repo/tree/blob URLs are handled by the GitHub installer
  }
  return url.href;
}

/* ================================================================ /project */

function filesListHtml(ctx: TgCtx, project: ProjectRow, files: Array<{ path: string; size: number }>): string {
  if (!files.length) return tr(ctx, 'proj.files_empty', { name: htmlEscape(project.name) });
  const shown = files.slice(0, 80);
  const lines = [tr(ctx, 'proj.files_title', { name: htmlEscape(project.name), count: files.length })];
  for (const f of shown) lines.push(`• <code>${htmlEscape(f.path)}</code> (${f.size} B)`);
  if (files.length > shown.length) lines.push(tr(ctx, 'proj.files_more', { count: files.length - shown.length }));
  return lines.join('\n');
}

export async function showProjectsMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const projects = await listProjects(ctx.db, ctx.ownerId);
  const lang = ctx.lang;
  if (!projects.length) {
    const html = `${tr(ctx, 'proj.title')}\n\n${tr(ctx, 'proj.empty')}`;
    const rows: TelegramButton[][] = [
      [btn(tr(ctx, 'btn.new_project'), 'pn:new')],
      [btn(tr(ctx, 'btn.close'), 'qa:close')],
    ];
    if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
    else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
    return;
  }
  const lines = [tr(ctx, 'proj.title'), ''];
  for (const p of projects.slice(0, 12)) {
    lines.push(`• <b>${htmlEscape(p.name)}</b>${p.id === ctx.settings.active_project_id ? ' 📂' : ''}${p.github_repo ? ` — <code>${htmlEscape(p.github_repo)}</code>` : ''}`);
  }
  lines.push('', tr(ctx, 'proj.hint'));
  const rows: TelegramButton[][] = [];
  for (let i = 0; i < projects.length && i < 12; i += 2) {
    rows.push(
      projects.slice(i, i + 2).map((p) => btn(`${p.id === ctx.settings.active_project_id ? '📂 ' : '📁 '}${clip(p.name, 26)}`, `po:${p.id}`)),
    );
  }
  rows.push([btn(tr(ctx, 'btn.new_project'), 'pn:new'), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
  void lang;
}

export async function showProjectDetail(ctx: TgCtx, project: ProjectRow, messageId?: number): Promise<void> {
  const stats = await projectStats(ctx.db, project.id);
  const lines = [
    tr(ctx, 'proj.opened', { name: htmlEscape(project.name), files: stats.files, kb: Math.round(stats.bytes / 1024) }),
  ];
  if (project.description) lines.push(htmlEscape(project.description));
  if (project.github_repo) lines.push(`GitHub: <code>${htmlEscape(project.github_repo)}</code>`);
  lines.push(`${tr(ctx, 'proj.changes_title', { name: htmlEscape(project.name) })} ${stats.changes}`);
  lines.push('');
  lines.push(tr(ctx, 'proj.hint'));
  const rows: TelegramButton[][] = [
    [btn('📄 Files', `pl:${project.id}`), btn('🕘 Changes', `pc:${project.id}`)],
    [btn(tr(ctx, 'btn.delete'), `pdel:${project.id}`), btn(tr(ctx, 'btn.projects'), 'qa:projects')],
    [btn(tr(ctx, 'btn.close'), 'qa:close')],
  ];
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function openProjectByRow(ctx: TgCtx, project: ProjectRow, messageId?: number): Promise<void> {
  await setActiveProject(ctx, project.id);
  await showProjectDetail(ctx, project, messageId);
}

async function projectImport(ctx: TgCtx, rest: string): Promise<void> {
  // Syntax: owner/repo[/path][@ref] [as name]   or   https://github.com/owner/repo[/tree/ref/path] [as name]
  const parts = rest.trim().split(/\s+as\s+/i);
  const spec = (parts[0] ?? '').trim();
  const asName = parts.length > 1 ? clip((parts.slice(1).join(' as ')).replace(/\s+/g, ' ').trim(), 60) : '';
  if (!spec) {
    await sendHtml(ctx, tr(ctx, 'proj.import_usage'));
    return;
  }
  let owner = '';
  let repo = '';
  let ref: string | null = null;
  let subPath = '';
  try {
    if (/^https?:\/\//i.test(spec)) {
      const url = new URL(spec);
      if (!/(^|\.)github\.com$/i.test(url.hostname)) throw new Error('Only github.com repositories are supported.');
      const segs = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
      owner = segs[0] ?? '';
      repo = (segs[1] ?? '').replace(/\.git$/i, '');
      if (segs[2] === 'tree' && segs[3]) {
        ref = segs[3]!;
        subPath = segs.slice(4).join('/');
      } else if (segs.length > 2) {
        subPath = segs.slice(2).join('/');
      }
    } else {
      let body = spec.replace(/^(?:www\.)?github\.com\//i, '');
      const at = body.lastIndexOf('@');
      if (at > 0) {
        ref = body.slice(at + 1).trim() || null;
        body = body.slice(0, at);
      }
      const segs = body.split('/').filter(Boolean);
      owner = segs[0] ?? '';
      repo = (segs[1] ?? '').replace(/\.git$/i, '');
      subPath = segs.slice(2).join('/');
    }
  } catch {
    await sendHtml(ctx, tr(ctx, 'proj.import_usage'));
    return;
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo)) {
    await sendHtml(ctx, tr(ctx, 'proj.import_usage'));
    return;
  }
  if (subPath.includes('..')) {
    await sendHtml(ctx, tr(ctx, 'proj.import_usage'));
    return;
  }
  subPath = subPath.replace(/\/+$/, '');
  await sendHtml(ctx, tr(ctx, 'proj.importing', { spec: htmlEscape(`${owner}/${repo}${subPath ? '/' + subPath : ''}${ref ? '@' + ref : ''}`) }));
  const token = await githubTokenOf(ctx);
  try {
    const gh = new GitHubClient(ctx.cfg, ctx.budget, token);
    const info = await gh.getRepo(owner, repo);
    const useRef = ref ?? info.defaultBranch;
    const commit = await gh.getCommitSha(owner, repo, useRef);
    const archive = await gh.downloadTarball(owner, repo, commit, 2_500_000);
    let scan;
    try {
      scan = await extractTarGz(
        archive,
        {
          maxFiles: 200,
          maxFileBytes: 180_000,
          maxTotalBytes: 4_000_000,
          skipPath: (p) => IMPORT_SKIP_DIRS.test(p) || IMPORT_SKIP_FILES.test(p),
        },
        { maxDecompressedBytes: 9_000_000, stripFirstSegment: true },
      );
    } catch (error) {
      if (error instanceof TarError) throw new Error(error.message);
      throw new Error('Could not unpack the repository archive (it may be too large or not a gzip tarball). Try importing a subfolder path instead.');
    }
    const files: Array<{ path: string; content: string }> = [];
    const decoder = new TextDecoder('utf-8', { fatal: false });
    for (const f of scan.files) {
      let rel = f.path;
      if (subPath) {
        if (rel === subPath) rel = rel.split('/').pop() ?? rel;
        else if (rel.startsWith(`${subPath}/`)) rel = rel.slice(subPath.length + 1);
        else continue;
      }
      if (!rel) continue;
      files.push({ path: rel, content: decoder.decode(f.data) });
    }
    if (!files.length) {
      throw new Error(
        subPath
          ? `No text files found under "${subPath}" in ${owner}/${repo}@${useRef}.`
          : `No importable text files were found in ${owner}/${repo}@${useRef}.`,
      );
    }
    const selected: Array<{ path: string; content: string }> = [];
    const encoder = new TextEncoder();
    let total = 0;
    let tooBig = 0;
    for (const f of files) {
      const bytes = encoder.encode(f.content).length;
      if (selected.length >= 80 || total + bytes > 1_000_000) {
        tooBig++;
        continue;
      }
      selected.push(f);
      total += bytes;
    }
    const desiredName = asName || repo;
    const project = await createProject(ctx.db, ctx.ownerId, {
      name: desiredName,
      description: clip(info.description ?? `Imported from ${info.fullName}`, 300),
      githubRepo: info.fullName,
      sourceUrl: info.htmlUrl,
    });
    const result = await bulkImportFiles({
      db: ctx.db,
      ownerId: ctx.ownerId,
      project,
      files: selected,
      source: 'github_import',
      summary: `Imported ${selected.length} file${selected.length === 1 ? '' : 's'} from ${info.fullName}@${useRef} (${commit.slice(0, 7)})`,
    });
    await setActiveProject(ctx, project.id);
    const skippedNotes: string[] = [];
    if (tooBig) skippedNotes.push(`Skipped ${tooBig} file(s): over the import limits (80 files / 1 MB total / 180 KB each) or ignored folders.`);
    if (scan.truncated) skippedNotes.push('Archive scanning stopped early because the repository is large; import a subfolder for more complete coverage.');
    if (scan.skipped) skippedNotes.push(`${scan.skipped} non-text or ignored file(s) skipped.`);
    await sendHtml(
      ctx,
      tr(ctx, 'proj.imported', {
        files: result.imported,
        kb: Math.round(result.bytes / 1024),
        repo: htmlEscape(`${info.fullName}@${useRef}`),
        name: htmlEscape(project.name),
        extra: htmlEscape(skippedNotes.join(' ')),
      }),
    );
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      await sendHtml(ctx, tr(ctx, 'proj.import_failed', { reason: htmlEscape('the request budget of this update ran out; send the import command again (nothing was saved)') }));
      return;
    }
    const reason = safeErrorText(error, [token, ...ctxSecrets(ctx)], 300);
    await sendHtml(ctx, tr(ctx, 'proj.import_failed', { reason: htmlEscape(reason) }));
    void GitHubError;
    void WorkspaceError;
  }
}

const IMPORT_SKIP_DIRS = /^(node_modules|vendor|dist|build|\.git|\.github\/workflows|cache|coverage)\//i;
const IMPORT_SKIP_FILES = /(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.min\.(js|css)|\.map|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|mov|wasm|exe|dll|so|dylib|jar|class|pyc))$/i;

export async function handleProjectCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  const first = (raw.split(/\s+/)[0] ?? '').toLowerCase();
  const rest = raw.slice(first.length).trim();
  if (!first || first === 'list') {
    await showProjectsMenu(ctx);
    return;
  }
  if (first === 'new') {
    if (!rest) {
      await setPending(ctx, { kind: 'project_new' });
      await sendHtml(ctx, tr(ctx, 'proj.new_ask'), { replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] } });
      return;
    }
    try {
      const project = await createProject(ctx.db, ctx.ownerId, { name: rest });
      await setActiveProject(ctx, project.id);
      await sendHtml(ctx, tr(ctx, 'proj.created', { name: htmlEscape(project.name) }));
    } catch (error) {
      await sendError(ctx, error);
    }
    return;
  }
  if (first === 'open') {
    if (!rest) {
      await showProjectsMenu(ctx);
      return;
    }
    const project = await findProject(ctx.db, ctx.ownerId, rest);
    if (!project) {
      await sendHtml(ctx, tr(ctx, 'proj.open_not_found', { name: htmlEscape(rest) }));
      return;
    }
    await openProjectByRow(ctx, project);
    return;
  }
  if (first === 'import') {
    await projectImport(ctx, rest);
    return;
  }
  // Remaining subcommands need an active project.
  const project = await activeProjectOf(ctx);
  if (!project) {
    await sendHtml(ctx, tr(ctx, 'proj.needs_active'));
    return;
  }
  if (first === 'files' || first === 'ls') {
    const prefix = rest.trim();
    let files;
    try {
      files = await listFileRows(ctx.db, project.id, prefix || undefined);
    } catch (error) {
      await sendError(ctx, error);
      return;
    }
    await sendHtml(ctx, filesListHtml(ctx, project, files));
    return;
  }
  if (first === 'read' || first === 'cat') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'proj.hint'));
      return;
    }
    let path: string;
    try {
      path = normalizeProjectPath(rest);
    } catch (error) {
      await sendError(ctx, error);
      return;
    }
    const row = await getFileRow(ctx.db, project.id, path);
    if (!row) {
      await sendHtml(ctx, tr(ctx, 'proj.file_not_found', { path: htmlEscape(path), name: htmlEscape(project.name) }));
      return;
    }
    const shown = clip(row.content, 3400);
    const truncated = shown.length < row.content.length;
    let html = `<b>${htmlEscape(path)}</b>\n<pre>${escapeHtml(shown)}</pre>`;
    if (truncated) html += `\n${tr(ctx, 'proj.read_truncated', { shown: shown.length, total: row.content.length, path: htmlEscape(path) })}`;
    await sendHtml(ctx, html);
    return;
  }
  if (first === 'send') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'proj.hint'));
      return;
    }
    let path: string;
    try {
      path = normalizeProjectPath(rest);
    } catch (error) {
      await sendError(ctx, error);
      return;
    }
    const row = await getFileRow(ctx.db, project.id, path);
    if (!row) {
      await sendHtml(ctx, tr(ctx, 'proj.file_not_found', { path: htmlEscape(path), name: htmlEscape(project.name) }));
      return;
    }
    if (!ctx.budget.canAfford(1)) return;
    try {
      const fileName = path.split('/').pop() || 'file.txt';
      await ctx.api.sendDocument(ctx.chatId, fileName, row.content, `<b>${tr(ctx, 'eng.docs_caption', { path: htmlEscape(path) })}</b>`);
    } catch (error) {
      await sendError(ctx, error);
    }
    return;
  }
  if (first === 'diff') {
    let change = null;
    if (rest) {
      let path: string;
      try {
        path = normalizeProjectPath(rest);
      } catch (error) {
        await sendError(ctx, error);
        return;
      }
      change = await getLatestChangeForPath(ctx.db, project.id, path);
      if (!change) {
        await sendHtml(ctx, tr(ctx, 'proj.diff_none', { path: htmlEscape(path) }));
        return;
      }
    } else {
      const latest = await listChanges(ctx.db, project.id, 1);
      if (!latest.length) {
        await sendHtml(ctx, tr(ctx, 'proj.no_changes'));
        return;
      }
      change = await getChange(ctx.db, ctx.ownerId, latest[0]!.id);
      if (!change) {
        await sendHtml(ctx, tr(ctx, 'proj.no_changes'));
        return;
      }
    }
    const diffShown = clip(change.diff || '(empty diff)', 3400);
    const html = `${tr(ctx, 'proj.diff_title', { path: htmlEscape(change.path), summary: htmlEscape(change.summary ?? change.action) })}\n<pre>${escapeHtml(diffShown)}</pre>`;
    await sendHtml(ctx, html);
    return;
  }
  if (first === 'changes') {
    const changes = await listChanges(ctx.db, project.id, 10);
    if (!changes.length) {
      await sendHtml(ctx, tr(ctx, 'proj.no_changes'));
      return;
    }
    const lines = [tr(ctx, 'proj.changes_title', { name: htmlEscape(project.name) })];
    for (const c of changes) {
      lines.push(`• <code>${htmlEscape(c.id)}</code> ${htmlEscape(c.action)} <b>${htmlEscape(c.path)}</b> — ${htmlEscape(clip(c.summary ?? '', 120))} · ${htmlEscape(c.created_at.slice(0, 16).replace('T', ' '))}`);
    }
    lines.push('', tr(ctx, 'proj.hint'));
    await sendHtml(ctx, lines.join('\n'));
    return;
  }
  if (first === 'search' || first === 'find') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'proj.hint'));
      return;
    }
    let hits;
    try {
      hits = await searchFiles(ctx.db, project.id, rest);
    } catch (error) {
      await sendError(ctx, error);
      return;
    }
    if (!hits.length) {
      await sendHtml(ctx, tr(ctx, 'proj.search_none', { query: htmlEscape(rest) }));
      return;
    }
    const lines = [tr(ctx, 'proj.search_results', { query: htmlEscape(rest), count: hits.length })];
    for (const h of hits) lines.push(`• <code>${htmlEscape(h.path)}:${h.line}</code> — ${htmlEscape(clip(h.snippet, 160))}`);
    await sendHtml(ctx, lines.join('\n'));
    return;
  }
  if (first === 'delete' || first === 'remove') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'proj.hint'));
      return;
    }
    const target = await findProject(ctx.db, ctx.ownerId, rest);
    if (!target) {
      await sendHtml(ctx, tr(ctx, 'proj.open_not_found', { name: htmlEscape(rest) }));
      return;
    }
    await sendHtml(ctx, tr(ctx, 'proj.delete_confirm', { name: htmlEscape(target.name) }), {
      replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `pdelx:${target.id}`),
    });
    return;
  }
  await sendHtml(ctx, tr(ctx, 'proj.hint'));
}

/* ================================================================ /session */

async function resolveSessionArg(ctx: TgCtx, arg: string): Promise<SessionRow | null> {
  const q = arg.trim();
  if (!q) return null;
  const sessions = await listSessions(ctx.db, ctx.ownerId, 10);
  if (/^\d+$/.test(q)) {
    const idx = Number(q);
    if (idx >= 1 && idx <= sessions.length) return sessions[idx - 1]!;
  }
  const lower = q.toLowerCase();
  return (
    sessions.find((s) => s.id === q) ??
    sessions.find((s) => s.title.toLowerCase() === lower) ??
    sessions.find((s) => s.title.toLowerCase().includes(lower)) ??
    null
  );
}

export async function showSessionsMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const sessions = await listSessions(ctx.db, ctx.ownerId, 10);
  const current = await activeSessionOf(ctx);
  const lines = [tr(ctx, 'sess.title')];
  if (current) {
    lines.push(tr(ctx, 'sess.current', { title: htmlEscape(clip(current.title, 40)), count: current.message_count }));
  } else {
    lines.push(tr(ctx, 'sess.no_current'));
  }
  lines.push('', tr(ctx, 'sess.hint'));
  const rows: TelegramButton[][] = [];
  sessions.forEach((s, i) => {
    rows.push([btn(`${current?.id === s.id ? '✅ ' : ''}${i + 1}. ${clip(s.title, 28)} · ${s.message_count}`, `so:${s.id}`)]);
  });
  rows.push([btn(tr(ctx, 'btn.new_chat'), 'sn:new'), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function switchSessionByRow(ctx: TgCtx, session: SessionRow, messageId?: number): Promise<void> {
  const respond = async (html: string) => {
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
  };
  const active = await getActiveRunForSession(ctx.db, session.id);
  if (active) {
    await respond(tr(ctx, 'sess.busy'));
    return;
  }
  await setActiveSession(ctx.db, String(ctx.chatId), session.id);
  ctx.settings.active_session_id = session.id;
  if (ctx.settings.active_agent_id !== session.agent_id) {
    await updateSettings(ctx.db, String(ctx.chatId), { active_agent_id: session.agent_id });
    ctx.settings.active_agent_id = session.agent_id;
  }
  await respond(tr(ctx, 'sess.switched', { title: htmlEscape(clip(session.title, 40)), count: session.message_count }));
}

export async function handleSessionCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  const first = (raw.split(/\s+/)[0] ?? '').toLowerCase();
  const rest = raw.slice(first.length).trim();
  if (!first || first === 'list') {
    await showSessionsMenu(ctx);
    return;
  }
  if (first === 'new') {
    await startNewSession(ctx, rest || undefined);
    return;
  }
  if (first === 'switch' || first === 'use') {
    if (!rest) {
      await showSessionsMenu(ctx);
      return;
    }
    const session = await resolveSessionArg(ctx, rest);
    if (!session) {
      await sendHtml(ctx, tr(ctx, 'sess.not_found'));
      return;
    }
    await switchSessionByRow(ctx, session);
    return;
  }
  if (first === 'rename') {
    const current = await activeSessionOf(ctx);
    if (!current) {
      await sendHtml(ctx, tr(ctx, 'sess.no_current'));
      return;
    }
    const title = clip(rest.replace(/\s+/g, ' ').trim(), 60);
    if (!title) {
      await sendHtml(ctx, tr(ctx, 'sess.hint'));
      return;
    }
    await updateSession(ctx.db, ctx.ownerId, current.id, { title });
    await sendHtml(ctx, tr(ctx, 'sess.renamed', { title: htmlEscape(title) }));
    return;
  }
  if (first === 'delete' || first === 'remove') {
    const target = rest ? await resolveSessionArg(ctx, rest) : await activeSessionOf(ctx);
    if (!target) {
      await sendHtml(ctx, tr(ctx, 'sess.not_found'));
      return;
    }
    await sendHtml(ctx, tr(ctx, 'sess.delete_confirm', { title: htmlEscape(clip(target.title, 46)) }), {
      replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `sdx:${target.id}`),
    });
    return;
  }
  if (first === 'clear' || first === 'reset') {
    const current = await activeSessionOf(ctx);
    if (!current) {
      await sendHtml(ctx, tr(ctx, 'sess.no_current'));
      return;
    }
    await sendHtml(ctx, tr(ctx, 'sess.clear_confirm', { title: htmlEscape(clip(current.title, 46)) }), {
      replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `scx:${current.id}`),
    });
    return;
  }
  await showSessionsMenu(ctx);
}

/* ================================================================ /memory */

export async function showMemoryMenu(ctx: TgCtx, messageId?: number): Promise<void> {
  const memories = await listMemories(ctx.db, ctx.ownerId, 12);
  let html: string;
  const rows: TelegramButton[][] = [];
  if (!memories.length) {
    html = `${tr(ctx, 'mem.title')}\n\n${tr(ctx, 'mem.empty')}`;
  } else {
    const lines = [tr(ctx, 'mem.title'), ''];
    for (const m of memories) {
      lines.push(`• <code>${htmlEscape(m.id)}</code> [${htmlEscape(m.kind)}/${htmlEscape(m.scope)}] ${htmlEscape(clip(m.content.replace(/\s+/g, ' '), 180))}`);
    }
    lines.push('', tr(ctx, 'mem.hint'));
    html = lines.join('\n');
    for (let i = 0; i < memories.length; i += 2) {
      rows.push(memories.slice(i, i + 2).map((m) => btn(`🗑 ${m.id}`, `md:${m.id}`)));
    }
  }
  rows.push([btn(tr(ctx, 'btn.close'), 'qa:close')]);
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

export async function handleMemoryCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  const first = (raw.split(/\s+/)[0] ?? '').toLowerCase();
  const rest = raw.slice(first.length).trim();
  if (!first || first === 'list') {
    await showMemoryMenu(ctx);
    return;
  }
  if (first === 'add' || first === 'save') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'mem.usage_add'));
      return;
    }
    try {
      const res = await saveMemory(ctx.db, ctx.ownerId, { content: rest, kind: 'fact', scope: 'global', source: 'owner' });
      await sendHtml(ctx, tr(ctx, 'mem.saved', { id: htmlEscape(res.id) }));
    } catch (error) {
      await sendError(ctx, error);
    }
    return;
  }
  if (first === 'search' || first === 'find') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'mem.hint'));
      return;
    }
    const session = await activeSessionOf(ctx);
    const found = await searchMemories(ctx.db, ctx.ownerId, rest, {
      projectId: ctx.settings.active_project_id ?? session?.project_id ?? null,
      sessionId: session?.id ?? null,
      limit: 8,
    });
    if (!found.length) {
      await sendHtml(ctx, tr(ctx, 'mem.search_none', { query: htmlEscape(rest) }));
      return;
    }
    const lines = [tr(ctx, 'mem.search_results', { query: htmlEscape(rest), count: found.length })];
    for (const m of found) {
      lines.push(`• <code>${htmlEscape(m.id)}</code> [${htmlEscape(m.kind)}/${htmlEscape(m.scope)}] ${htmlEscape(clip(m.content.replace(/\s+/g, ' '), 220))}`);
    }
    await sendHtml(ctx, lines.join('\n'));
    return;
  }
  if (first === 'forget' || first === 'delete' || first === 'remove') {
    const id = rest.split(/\s+/)[0] ?? '';
    if (!id) {
      await sendHtml(ctx, tr(ctx, 'mem.hint'));
      return;
    }
    const removed = await deleteMemory(ctx.db, ctx.ownerId, id);
    await sendHtml(ctx, removed ? tr(ctx, 'mem.forgotten', { id: htmlEscape(id) }) : tr(ctx, 'mem.forget_none', { id: htmlEscape(id) }));
    return;
  }
  if (first === 'clear') {
    await sendHtml(ctx, tr(ctx, 'mem.clear_confirm'), {
      replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_clear'), 'mcl:yes', 'mcl:no'),
    });
    return;
  }
  await showMemoryMenu(ctx);
}

/* ================================================================ /files */

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function mediaName(meta: { kind: string; file_name: string | null; id: string }): string {
  return meta.file_name || `${meta.kind}-${meta.id}.bin`;
}

async function showFilesList(ctx: TgCtx): Promise<void> {
  const rows = await listMediaFiles(ctx.db, ctx.ownerId, 30);
  if (!rows.length) {
    await sendHtml(ctx, tr(ctx, 'files.empty', { limit: sizeLabel(MAX_MEDIA_BYTES) }));
    return;
  }
  const lines = rows.map((r) =>
    tr(ctx, 'files.item', {
      id: htmlEscape(r.id),
      kind: htmlEscape(r.kind),
      name: htmlEscape(clip(r.file_name ?? '—', 60)),
      size: sizeLabel(Number(r.size ?? 0)),
      date: htmlEscape(String(r.created_at ?? '').slice(0, 16).replace('T', ' ')),
    }),
  );
  await sendHtml(ctx, tr(ctx, 'files.title', { count: rows.length, lines: lines.join('\n'), hint: tr(ctx, 'files.hint') }));
}

export async function handleFilesCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  const first = (raw.split(/\s+/)[0] ?? '').toLowerCase();
  const rest = raw.slice(first.length).trim();
  if (!first || first === 'list' || first === 'ls') {
    await showFilesList(ctx);
    return;
  }
  if (first === 'send' || first === 'get' || first === 'resend') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'files.usage'));
      return;
    }
    const item = await getMediaWithData(ctx.db, ctx.ownerId, rest);
    if (!item) {
      await sendHtml(ctx, tr(ctx, 'files.not_found', { id: htmlEscape(rest) }));
      return;
    }
    const name = mediaName(item);
    try {
      const bytes = base64ToBytes(item.data_b64);
      await ctx.api.sendMedia(ctx.chatId, String(item.kind), name, bytes, item.mime ?? 'application/octet-stream');
      await sendHtml(ctx, tr(ctx, 'files.sent', { name: htmlEscape(name) }));
    } catch (error) {
      if (error instanceof BudgetExceededError) throw error;
      await sendHtml(
        ctx,
        tr(ctx, 'files.send_failed', {
          name: htmlEscape(name),
          reason: htmlEscape(safeErrorText(error, ctxSecrets(ctx), 200)),
        }),
      );
    }
    return;
  }
  if (first === 'delete' || first === 'remove' || first === 'del') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'files.usage'));
      return;
    }
    const meta = await getMediaMeta(ctx.db, ctx.ownerId, rest);
    if (!meta) {
      await sendHtml(ctx, tr(ctx, 'files.not_found', { id: htmlEscape(rest) }));
      return;
    }
    await deleteMediaFile(ctx.db, ctx.ownerId, meta.id);
    await sendHtml(ctx, tr(ctx, 'files.deleted', { id: htmlEscape(meta.id), name: htmlEscape(mediaName(meta)) }));
    return;
  }
  if (first === 'info' || first === 'show') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'files.usage'));
      return;
    }
    const meta = await getMediaMeta(ctx.db, ctx.ownerId, rest);
    if (!meta) {
      await sendHtml(ctx, tr(ctx, 'files.not_found', { id: htmlEscape(rest) }));
      return;
    }
    await sendHtml(
      ctx,
      tr(ctx, 'files.info', {
        id: htmlEscape(meta.id),
        name: htmlEscape(mediaName(meta)),
        kind: htmlEscape(meta.kind),
        mime: htmlEscape(meta.mime ?? 'application/octet-stream'),
        size: sizeLabel(Number(meta.size ?? 0)),
        date: htmlEscape(String(meta.created_at ?? '').slice(0, 16).replace('T', ' ')),
      }),
    );
    return;
  }
  await sendHtml(ctx, tr(ctx, 'files.hint'));
}

/* ================================================================ /mcp */

function mcpToolNames(row: { tools_json: string }): string[] {
  return parseMcpTools(row).map((t) => t.name);
}

export async function showMcpList(ctx: TgCtx): Promise<void> {
  const rows = await listMcpServers(ctx.db, ctx.ownerId);
  if (!rows.length) {
    await sendHtml(ctx, tr(ctx, 'mcp.empty'));
    return;
  }
  const lines: string[] = [];
  for (const row of rows) {
    const tools = mcpToolNames(row);
    const status = row.enabled !== 1 ? '⛔ disabled' : row.last_status === 'ok' ? '✅ ready' : row.last_status === 'error' ? '⚠️ error' : '• not refreshed';
    lines.push(
      `• <b>${htmlEscape(row.name)}</b> (<code>${htmlEscape(row.id)}</code>) — ${status}\n  <code>${htmlEscape(clip(row.url, 120))}</code>\n  tools (${tools.length}): ${tools.length ? htmlEscape(tools.slice(0, 20).join(', ')) : '—'}${row.last_error ? `\n  <i>${htmlEscape(clip(row.last_error, 180))}</i>` : ''}`,
    );
  }
  await sendHtml(ctx, tr(ctx, 'mcp.list', { count: rows.length, lines: lines.join('\n'), hint: tr(ctx, 'mcp.hint') }));
}

export async function handleMcpCommand(ctx: TgCtx, args: string): Promise<void> {
  const raw = args.trim();
  const first = (raw.split(/\s+/)[0] ?? '').toLowerCase();
  const rest = raw.slice(first.length).trim();
  if (!first || first === 'list' || first === 'status') {
    await showMcpList(ctx);
    return;
  }
  if (first === 'add' || first === 'new') {
    await startMcpAdd(ctx);
    return;
  }
  if (first === 'remove' || first === 'delete') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'mcp.hint'));
      return;
    }
    const server = await getMcpServer(ctx.db, ctx.ownerId, rest);
    if (!server) {
      await sendHtml(ctx, tr(ctx, 'mcp.not_found', { name: htmlEscape(rest) }));
      return;
    }
    await deleteMcpServer(ctx.db, ctx.ownerId, server.id);
    await sendHtml(ctx, tr(ctx, 'mcp.removed', { name: htmlEscape(server.name), id: htmlEscape(server.id) }));
    return;
  }
  if (first === 'enable' || first === 'disable') {
    if (!rest) {
      await sendHtml(ctx, tr(ctx, 'mcp.hint'));
      return;
    }
    const server = await getMcpServer(ctx.db, ctx.ownerId, rest);
    if (!server) {
      await sendHtml(ctx, tr(ctx, 'mcp.not_found', { name: htmlEscape(rest) }));
      return;
    }
    const enable = first === 'enable';
    await setMcpServerEnabled(ctx.db, ctx.ownerId, server.id, enable);
    await sendHtml(ctx, tr(ctx, enable ? 'mcp.enabled' : 'mcp.disabled', { name: htmlEscape(server.name), id: htmlEscape(server.id) }));
    return;
  }
  if (first === 'refresh' || first === 'test' || first === 'tools') {
    if (rest) {
      const server = await getMcpServer(ctx.db, ctx.ownerId, rest);
      if (!server) {
        await sendHtml(ctx, tr(ctx, 'mcp.not_found', { name: htmlEscape(rest) }));
        return;
      }
      if (!ctx.budget.canAfford(7)) {
        await sendHtml(ctx, tr(ctx, 'mcp.budget_low'));
        return;
      }
      try {
        const { tools } = await refreshMcpServer({ db: ctx.db, ownerId: ctx.ownerId, server, budget: ctx.budget, box: ctx.box });
        const list = tools.length
          ? tools.slice(0, 40).map((t) => `• <code>${htmlEscape(t.name)}</code>${t.description ? ` — ${htmlEscape(clip(t.description, 120))}` : ''}`).join('\n')
          : tr(ctx, 'mcp.no_tools');
        await sendHtml(ctx, tr(ctx, 'mcp.refreshed', { name: htmlEscape(server.name), id: htmlEscape(server.id), count: tools.length, list }));
      } catch (error) {
        await sendError(ctx, error);
      }
      return;
    }
    const rows = await listMcpServers(ctx.db, ctx.ownerId);
    if (!rows.length) {
      await sendHtml(ctx, tr(ctx, 'mcp.empty'));
      return;
    }
    const lines: string[] = [];
    for (const row of rows) {
      if (!ctx.budget.canAfford(8)) {
        lines.push(`• ${row.id}: skipped (request budget used up — run /mcp refresh ${row.id} again)`);
        break;
      }
      try {
        const { tools } = await refreshMcpServer({ db: ctx.db, ownerId: ctx.ownerId, server: row, budget: ctx.budget, box: ctx.box });
        lines.push(`• ${row.id}: ok — ${tools.length} tool(s)`);
      } catch (error) {
        lines.push(`• ${row.id}: ${safeErrorText(error, ctxSecrets(ctx), 160)}`);
      }
    }
    await sendHtml(ctx, tr(ctx, 'mcp.refreshed_all', { lines: htmlEscape(lines.join('\n')) }));
    return;
  }
  await sendHtml(ctx, tr(ctx, 'mcp.hint'));
}

/* ================================================================ command router */

const KNOWN_COMMANDS = new Set([
  'start',
  'help',
  'cancel',
  'new',
  'skip',
  'status',
  'settings',
  'provider',
  'model',
  'apikey',
  'baseurl',
  'agent',
  'tools',
  'skills',
  'skill',
  'project',
  'session',
  'memory',
  'mcp',
  'files',
]);

export function parseCommand(text: string): { cmd: string; args: string } | null {
  const m = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  return { cmd: m[1]!.toLowerCase(), args: (m[2] ?? '').trim() };
}

export async function handleCommand(ctx: TgCtx, text: string): Promise<void> {
  const parsed = parseCommand(text);
  if (!parsed) {
    await sendHtml(ctx, tr(ctx, 'cmd.unknown'));
    return;
  }
  const { cmd, args } = parsed;
  if (!KNOWN_COMMANDS.has(cmd)) {
    await sendHtml(ctx, tr(ctx, 'cmd.unknown'));
    return;
  }
  if (cmd === 'cancel') {
    await cancelCurrent(ctx);
    return;
  }
  if (cmd === 'skip') {
    const ok = await (await import('./flows.js')).handleSkip(ctx);
    if (!ok) await sendHtml(ctx, tr(ctx, 'cmd.unknown'));
    return;
  }
  // Any other command abandons a pending text-input flow.
  if (ctx.settings.pending_state) {
    const p = pendingOf(ctx.settings);
    if (p) await clearPending(ctx);
    else ctx.settings.pending_state = null;
  }
  switch (cmd) {
    case 'start':
      await sendStart(ctx);
      return;
    case 'help':
      await sendHelp(ctx);
      return;
    case 'new':
      await startNewSession(ctx, args || undefined);
      return;
    case 'status':
      await showStatus(ctx);
      return;
    case 'settings':
      await showSettingsMenu(ctx);
      return;
    case 'provider':
      await handleProviderCommand(ctx, args);
      return;
    case 'model':
      await showModelMenu(ctx);
      return;
    case 'apikey':
      await handleApikeyCommand(ctx, args);
      return;
    case 'baseurl':
      await handleBaseurlCommand(ctx, args);
      return;
    case 'agent':
      await handleAgentCommand(ctx, args);
      return;
    case 'tools':
      await showTools(ctx);
      return;
    case 'skills':
      await showSkillsMenu(ctx);
      return;
    case 'skill':
      await handleSkillCommand(ctx, args);
      return;
    case 'project':
      await handleProjectCommand(ctx, args);
      return;
    case 'session':
      await handleSessionCommand(ctx, args);
      return;
    case 'memory':
      await handleMemoryCommand(ctx, args);
      return;
    case 'mcp':
      await handleMcpCommand(ctx, args);
      return;
    case 'files':
      await handleFilesCommand(ctx, args);
      return;
    default:
      await sendHtml(ctx, tr(ctx, 'cmd.unknown'));
  }
}

/* ================================================================ /apikey /baseurl */

async function handleApikeyCommand(ctx: TgCtx, args: string): Promise<void> {
  const providers = await listProviders(ctx.db, ctx.ownerId);
  if (!providers.length) {
    await sendHtml(ctx, tr(ctx, 'model.no_providers'));
    return;
  }
  let provider: ProviderRow | null = null;
  if (args.trim()) {
    provider = await findProviderByQuery(ctx, args.trim());
    if (!provider) {
      await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(args.trim()) }));
      return;
    }
  } else if (providers.length === 1) {
    provider = providers[0]!;
  }
  if (!provider) {
    const rows: TelegramButton[][] = [];
    for (const p of providers.slice(0, 10)) rows.push([btn(p.name, `ak:${p.id}`)]);
    await sendHtml(ctx, tr(ctx, 'flow.apikey_usage'), { replyMarkup: { inline_keyboard: rows } });
    return;
  }
  await setPending(ctx, { kind: 'apikey', providerId: provider.id });
  await sendHtml(ctx, tr(ctx, 'flow.apikey_for', { name: htmlEscape(provider.name) }), {
    replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.skip'), 'fl:skip'), btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] },
  });
}

async function handleBaseurlCommand(ctx: TgCtx, args: string): Promise<void> {
  const providers = await listProviders(ctx.db, ctx.ownerId);
  if (!providers.length) {
    await sendHtml(ctx, tr(ctx, 'model.no_providers'));
    return;
  }
  let provider: ProviderRow | null = null;
  if (args.trim()) {
    provider = await findProviderByQuery(ctx, args.trim());
    if (!provider) {
      await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(args.trim()) }));
      return;
    }
  } else if (providers.length === 1) {
    provider = providers[0]!;
  }
  if (!provider) {
    const rows: TelegramButton[][] = [];
    for (const p of providers.slice(0, 10)) rows.push([btn(p.name, `bu:${p.id}`)]);
    await sendHtml(ctx, tr(ctx, 'flow.baseurl_usage'), { replyMarkup: { inline_keyboard: rows } });
    return;
  }
  await setPending(ctx, { kind: 'baseurl', providerId: provider.id });
  await sendHtml(ctx, tr(ctx, 'flow.baseurl_for', { name: htmlEscape(provider.name) }), {
    replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] },
  });
}

/* ================================================================ misc exports */

export { runSweep, titleFromText, getActiveRunForSession, validateCustomHeaders, createSession, deleteSkill };
export type { AgentRow };
