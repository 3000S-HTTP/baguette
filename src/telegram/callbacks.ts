import { clip } from '../core/text.js';
import { nowIso } from '../core/db.js';
import { BudgetExceededError } from '../core/budget.js';
import { safeErrorText } from '../core/redact.js';
import {
  decideApproval,
  deleteProvider,
  deleteSecret,
  getActiveRunForSession,
  getAgent,
  getApproval,
  getModel,
  getProvider,
  getRun,
  getSession,
  listModels,
  listProviders,
  listSessions,
  rememberModel,
  setActiveSession,
  setDefaultProvider,
  updateAgent,
  updateRun,
  updateSettings,
  updateSession,
} from '../db/repo.js';
import type { AgentRow, SessionRow } from '../db/types.js';
import { BUILTIN_AGENTS } from '../agent/profiles.js';
import { runSlice } from '../agent/engine.js';
import { skillAllowedForAgent, parseSessionActiveSkills } from '../agent/skillContext.js';
import { deleteSkill, getSkill, setSkillFlag, updateSkill } from '../skills/manager.js';
import { deleteProject, getProject, listChanges, listFileRows } from '../workspace/service.js';
import { clearMemories, deleteMemory } from '../memory/service.js';
import { TOOL_NAMES } from '../tools/names.js';
import type { InlineKeyboard, TelegramButton, TelegramCallbackQuery } from './api.js';
import { btn, confirmKeyboard, promptKeyboard } from './keyboards.js';
import {
  clearPending,
  ctxSecrets,
  editHtml,
  ensureSession,
  htmlEscape,
  pendingOf,
  pendingKind,
  sendHtml,
  setPending,
  tr,
  type TgCtx,
} from './context.js';
import { abortFlow, chooseProtocol, handleSkip, startProviderAdd } from './flows.js';
import {
  fetchModelsAndShow,
  githubTokenOf,
  showAgentEditor,
  showAgentMenu,
  showAgentModelProviders,
  showAgentTools,
  showModelMenu,
  showMemoryMenu,
  showProjectsMenu,
  showProviders,
  showSettingsMenu,
  showSkillDetail,
  showSkillsMenu,
  showSessionsMenu,
  showStatus,
  showTools,
  openProjectByRow,
  startNewSession,
  switchAgent,
  switchSessionByRow,
  startCustomModel,
  testProvider,
  sendHelp,
  sendStart,
} from './commands.js';

/* ---------------------------------------------------------------- helpers */

function modelSelectedHtml(ctx: TgCtx, model: string, providerName: string): string {
  return tr(ctx, 'model.selected', { model: htmlEscape(model), provider: htmlEscape(providerName) });
}

function filesHtml(ctx: TgCtx, name: string, files: Array<{ path: string; size: number }>): string {
  if (!files.length) return tr(ctx, 'proj.files_empty', { name: htmlEscape(name) });
  const shown = files.slice(0, 80);
  const lines = [tr(ctx, 'proj.files_title', { name: htmlEscape(name), count: files.length })];
  for (const f of shown) lines.push(`• <code>${htmlEscape(f.path)}</code> (${f.size} B)`);
  if (files.length > shown.length) lines.push(tr(ctx, 'proj.files_more', { count: files.length - shown.length }));
  return lines.join('\n');
}

async function applyModelPick(ctx: TgCtx, index: number, messageId: number | undefined): Promise<void> {
  const state = pendingKind(ctx.settings, 'model_pick');
  const models = state && Array.isArray(state.models) ? (state.models as string[]) : [];
  const providerId = state ? String(state.providerId ?? '') : '';
  const target = state ? String(state.target ?? 'session') : 'session';
  const agentId = state ? String(state.agentId ?? '') : '';
  const model = Number.isInteger(index) && index >= 0 && index < models.length ? models[index]! : null;
  if (!state || !model) {
    await sendHtml(ctx, tr(ctx, 'cmd.btn.expired'));
    return;
  }
  const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
  if (!provider) {
    await clearPending(ctx);
    await sendHtml(ctx, tr(ctx, 'prov.not_found', { name: htmlEscape(providerId || '?') }));
    return;
  }
  await rememberModel(ctx.db, ctx.ownerId, provider.id, model, { touch: true });
  let html: string;
  if (target === 'agent' && agentId) {
    const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
    if (!agent) {
      await clearPending(ctx);
      await sendHtml(ctx, tr(ctx, 'agent.pick_agent_first'));
      return;
    }
    await updateAgent(ctx.db, agentId, { provider_id: provider.id, model_id: model });
    html = tr(ctx, 'model.agent_selected', {
      agent: htmlEscape(agent.name),
      model: htmlEscape(model),
      provider: htmlEscape(provider.name),
    });
  } else {
    const { session } = await ensureSession(ctx);
    await updateSession(ctx.db, ctx.ownerId, session.id, { provider_id: provider.id, model_id: model });
    html = modelSelectedHtml(ctx, model, provider.name);
  }
  await clearPending(ctx);
  if (messageId != null) await editHtml(ctx, messageId, html);
  else await sendHtml(ctx, html);
}

async function showProviderModels(ctx: TgCtx, providerId: string, messageId: number | undefined): Promise<void> {
  const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
  if (!provider) {
    const html = tr(ctx, 'prov.not_found', { name: htmlEscape(providerId) });
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
    return;
  }
  const session = ctx.settings.active_session_id ? await getSession(ctx.db, ctx.ownerId, ctx.settings.active_session_id) : null;
  const remembered = (await listModels(ctx.db, ctx.ownerId, provider.id)).slice(0, 12);
  const lines = [
    tr(ctx, 'model.title'),
    session?.model_id && session.provider_id === provider.id
      ? tr(ctx, 'model.current', { model: htmlEscape(session.model_id), provider: htmlEscape(provider.name) })
      : tr(ctx, 'model.current_none'),
    tr(ctx, 'model.by_provider', { provider: htmlEscape(provider.name) }),
  ];
  if (provider.default_model) lines.push(tr(ctx, 'model.provider_default', { model: htmlEscape(provider.default_model) }));
  if (remembered.length) {
    lines.push('', tr(ctx, 'model.recent_for_provider'));
    for (const m of remembered) lines.push(`• <code>${htmlEscape(m.model_id)}</code>`);
  }
  const rows: TelegramButton[][] = [];
  for (let i = 0; i < remembered.length; i += 2) {
    rows.push(
      remembered.slice(i, i + 2).map((m) => btn(`🕘 ${clip(m.model_id, 26)}`, `mm:${m.id}`)),
    );
  }
  rows.push([btn(tr(ctx, 'btn.fetch_models'), `mf:${provider.id}`)]);
  rows.push([btn(tr(ctx, 'btn.custom_model'), `mc:${provider.id}`)]);
  rows.push([btn(tr(ctx, 'btn.back'), 'qa:model'), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = lines.join('\n');
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

async function showCustomProviderPicker(ctx: TgCtx, messageId: number | undefined): Promise<void> {
  const providers = (await listProviders(ctx.db, ctx.ownerId)).filter((p) => p.enabled === 1);
  if (!providers.length) {
    await sendHtml(ctx, tr(ctx, 'model.no_providers'));
    return;
  }
  const rows: TelegramButton[][] = providers
    .slice(0, 10)
    .map((p) => [btn(`${p.is_default === 1 ? '⭐ ' : ''}${clip(p.name, 30)}`, `mc:${p.id}`)]);
  rows.push([btn(tr(ctx, 'btn.back'), 'qa:model'), btn(tr(ctx, 'btn.close'), 'qa:close')]);
  const html = `${tr(ctx, 'model.title')}\n${tr(ctx, 'model.pick_provider')}`;
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

async function showProjectFiles(ctx: TgCtx, projectId: string, messageId: number | undefined): Promise<void> {
  const project = await getProject(ctx.db, ctx.ownerId, projectId);
  if (!project) {
    const html = tr(ctx, 'proj.open_not_found', { name: htmlEscape(projectId) });
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
    return;
  }
  const files = await listFileRows(ctx.db, project.id);
  const html = filesHtml(ctx, project.name, files);
  const rows: TelegramButton[][] = [
    [btn('🕘 Changes', `pc:${project.id}`), btn(tr(ctx, 'btn.back'), `po:${project.id}`)],
    [btn(tr(ctx, 'btn.close'), 'qa:close')],
  ];
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

async function showProjectChanges(ctx: TgCtx, projectId: string, messageId: number | undefined): Promise<void> {
  const project = await getProject(ctx.db, ctx.ownerId, projectId);
  if (!project) {
    const html = tr(ctx, 'proj.open_not_found', { name: htmlEscape(projectId) });
    if (messageId != null) await editHtml(ctx, messageId, html);
    else await sendHtml(ctx, html);
    return;
  }
  const changes = await listChanges(ctx.db, project.id, 10);
  let html: string;
  if (!changes.length) {
    html = tr(ctx, 'proj.no_changes');
  } else {
    const lines = [tr(ctx, 'proj.changes_title', { name: htmlEscape(project.name) }), ''];
    for (const c of changes) {
      lines.push(
        `• ${htmlEscape(c.action)} <b>${htmlEscape(c.path)}</b> — ${htmlEscape(clip(c.summary ?? '', 110))} · ${htmlEscape(c.created_at.slice(0, 16).replace('T', ' '))}`,
      );
    }
    lines.push('', tr(ctx, 'proj.hint'));
    html = lines.join('\n');
  }
  const rows: TelegramButton[][] = [
    [btn('📄 Files', `pl:${project.id}`), btn(tr(ctx, 'btn.back'), `po:${project.id}`)],
    [btn(tr(ctx, 'btn.close'), 'qa:close')],
  ];
  if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: { inline_keyboard: rows } });
  else await sendHtml(ctx, html, { replyMarkup: { inline_keyboard: rows } });
}

async function deleteSessionCompletely(ctx: TgCtx, session: SessionRow): Promise<'deleted' | 'busy'> {
  const run = await getActiveRunForSession(ctx.db, session.id);
  if (run) return 'busy';
  await ctx.db.batch([
    ctx.db.stmt('DELETE FROM approvals WHERE run_id IN (SELECT id FROM runs WHERE session_id = ?)', session.id),
    ctx.db.stmt('DELETE FROM runs WHERE session_id = ?', session.id),
    ctx.db.stmt('DELETE FROM messages WHERE session_id = ?', session.id),
    ctx.db.stmt('DELETE FROM sessions WHERE id = ? AND owner_id = ?', session.id, ctx.ownerId),
    // Settings rows are per chat: every chat that was pointed at this session falls back to none.
    ctx.db.stmt('UPDATE settings SET active_session_id = NULL, updated_at = ? WHERE active_session_id = ?', nowIso(), session.id),
  ]);
  if (ctx.settings.active_session_id === session.id) {
    const next = (await listSessions(ctx.db, ctx.ownerId, 1))[0] ?? null;
    await setActiveSession(ctx.db, String(ctx.chatId), next?.id ?? null);
    ctx.settings.active_session_id = next?.id ?? null;
    if (next && ctx.settings.active_agent_id !== next.agent_id) {
      await updateSettings(ctx.db, String(ctx.chatId), { active_agent_id: next.agent_id });
      ctx.settings.active_agent_id = next.agent_id;
    }
    if (next?.project_id && ctx.settings.active_project_id !== next.project_id) {
      await updateSettings(ctx.db, String(ctx.chatId), { active_project_id: next.project_id });
      ctx.settings.active_project_id = next.project_id;
    }
  }
  return 'deleted';
}

async function clearSessionMessages(ctx: TgCtx, sessionId: string): Promise<'cleared' | 'busy'> {
  const run = await getActiveRunForSession(ctx.db, sessionId);
  if (run) return 'busy';
  const now = nowIso();
  await ctx.db.batch([
    ctx.db.stmt('DELETE FROM messages WHERE session_id = ?', sessionId),
    ctx.db.stmt(
      `UPDATE sessions SET message_count = 0, summary = NULL, summary_upto = 0, active_skills = '[]', updated_at = ? WHERE id = ? AND owner_id = ?`,
      now,
      sessionId,
      ctx.ownerId,
    ),
  ]);
  return 'cleared';
}

async function restoreAgentDefaults(ctx: TgCtx, agentId: string): Promise<AgentRow | null> {
  const def = BUILTIN_AGENTS.find((a) => a.id === agentId);
  const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
  if (!def || !agent) return null;
  await updateAgent(ctx.db, agentId, {
    system_prompt: def.system_prompt,
    tools: JSON.stringify(def.tools),
    skills: def.skills === '*' ? '"*"' : JSON.stringify(def.skills),
    provider_id: null,
    model_id: null,
    temperature: null,
    max_tokens: null,
  });
  return agent;
}

/* ---------------------------------------------------------------- approvals */

/** Applies an approval decision. Returns false when the button was already used or expired. */
async function handleApproval(ctx: TgCtx, approvalId: string, decision: 'approved' | 'denied', messageId: number | undefined): Promise<boolean> {
  const approval = await getApproval(ctx.db, approvalId);
  if (!approval) {
    await sendHtml(ctx, tr(ctx, 'cmd.btn.expired'));
    return false;
  }
  const changed = await decideApproval(ctx.db, approvalId, decision);
  if (!changed) {
    if (messageId != null) await editHtml(ctx, messageId, `${htmlEscape(approval.summary)}\n\n⏳ ${htmlEscape(tr(ctx, 'cmd.btn.expired'))}`);
    await sendHtml(ctx, tr(ctx, 'cmd.btn.expired'));
    return false;
  }
  const note = tr(ctx, decision === 'approved' ? 'eng.approved_note' : 'eng.denied_note');
  if (messageId != null) {
    let base = approval.summary;
    if (approval.preview) base += `\n\n${clip(approval.preview, 900)}`;
    await editHtml(ctx, messageId, `✅ <b>${htmlEscape(approval.tool_name)}</b>\n${htmlEscape(base)}\n\n${htmlEscape(note)}`);
  }
  const run = await getRun(ctx.db, approval.run_id);
  if (run && run.status === 'waiting_approval') {
    await updateRun(ctx.db, run.id, { status: 'queued', resume_at: 0 });
    if (ctx.budget.canAfford(10)) {
      try {
        await runSlice({ env: ctx.env, cfg: ctx.cfg, budget: ctx.budget, box: ctx.box, mode: 'webhook' }, run.id);
      } catch {
        /* the cron sweeper will continue the run */
      }
    }
  } else if (!run) {
    await sendHtml(ctx, tr(ctx, 'cmd.btn.expired'));
  }
  return true;
}

/* ---------------------------------------------------------------- language / settings */

async function changeLanguage(ctx: TgCtx, lang: 'en' | 'fa', messageId: number | undefined): Promise<string> {
  if (ctx.settings.language !== lang) {
    await updateSettings(ctx.db, String(ctx.chatId), { language: lang });
    ctx.settings.language = lang;
  }
  ctx.lang = lang;
  if (messageId != null) await showSettingsMenu(ctx, messageId);
  return tr(ctx, 'set.lang_changed');
}

/* ---------------------------------------------------------------- skills */

async function refreshSkillDetail(ctx: TgCtx, skillId: string, messageId: number | undefined): Promise<void> {
  await showSkillDetail(ctx, skillId, messageId);
}

async function toggleSkillInChat(ctx: TgCtx, skillId: string): Promise<string> {
  const skill = await getSkill(ctx.db, ctx.ownerId, skillId);
  if (!skill) return tr(ctx, 'skill.not_found', { name: htmlEscape(skillId) });
  const { session } = await ensureSession(ctx);
  const current = parseSessionActiveSkills(session);
  const isActive = current.includes(skill.id);
  if (!isActive) {
    if (skill.enabled !== 1) return `⛔ ${skill.name || skill.id}: ${tr(ctx, 'skill.disabled', { name: htmlEscape(skill.id) })}`;
    const agentId = session.agent_id || ctx.settings.active_agent_id || 'general';
    const agent = (await getAgent(ctx.db, ctx.ownerId, agentId)) ?? (await getAgent(ctx.db, ctx.ownerId, 'general'));
    if (agent && !skillAllowedForAgent(agent, skill.id)) {
      return tr(ctx, 'cmd.error', { reason: htmlEscape(`Skill "${skill.id}" is not permitted for agent "${agent.name}". Switch agent or edit its skills.`) });
    }
    const next = [...current, skill.id];
    await updateSession(ctx.db, ctx.ownerId, session.id, { active_skills: JSON.stringify(next) });
    return tr(ctx, 'skill.used', { name: htmlEscape(skill.id) });
  }
  const next = current.filter((id) => id !== skill.id);
  await updateSession(ctx.db, ctx.ownerId, session.id, { active_skills: JSON.stringify(next) });
  return tr(ctx, 'skill.unused', { name: htmlEscape(skill.id) });
}

/* ---------------------------------------------------------------- main router */

/**
 * Handles one inline-keyboard callback query. Every code path answers the callback
 * (at most once) and edits/sends at most a couple of messages, keeping well inside
 * the invocation subrequest budget. Never throws: errors are logged by the caller.
 */
export async function handleCallback(ctx: TgCtx, cb: TelegramCallbackQuery): Promise<void> {
  const data = (cb.data ?? '').trim();
  const messageId = cb.message?.message_id;
  let acked = false;
  const ack = async (text?: string, alert = false): Promise<void> => {
    if (acked) return;
    acked = true;
    try {
      await ctx.api.answerCallbackQuery(cb.id, text ? text.replace(/<[^>]+>/g, '') : undefined, alert);
    } catch {
      /* ignore */
    }
  };

  if (!data) {
    await ack();
    return;
  }
  if (!ctx.budget.canAfford(4)) {
    await ack(tr(ctx, 'misc.busy_button'), true);
    return;
  }

  const sep = data.indexOf(':');
  const prefix = sep === -1 ? data : data.slice(0, sep);
  const rest = sep === -1 ? '' : data.slice(sep + 1);
  const parts = rest ? rest.split(':') : [];

  switch (prefix) {
    /* ------------------------------------------------ quick actions */
    case 'qa': {
      switch (rest) {
        case 'new':
          await ack();
          await startNewSession(ctx);
          return;
        case 'model':
          await ack();
          await showModelMenu(ctx, messageId);
          return;
        case 'providers':
          await ack();
          await showProviders(ctx, messageId);
          return;
        case 'agent':
          await ack();
          await showAgentMenu(ctx, messageId);
          return;
        case 'skills':
          await ack();
          await showSkillsMenu(ctx, messageId);
          return;
        case 'tools':
          await ack();
          await showTools(ctx, messageId);
          return;
        case 'projects':
          await ack();
          await showProjectsMenu(ctx, messageId);
          return;
        case 'sessions':
          await ack();
          await showSessionsMenu(ctx, messageId);
          return;
        case 'memory':
          await ack();
          await showMemoryMenu(ctx, messageId);
          return;
        case 'status':
          await ack();
          await showStatus(ctx, messageId);
          return;
        case 'settings':
          await ack();
          await showSettingsMenu(ctx, messageId);
          return;
        case 'help':
          await ack();
          await sendHelp(ctx);
          return;
        case 'start':
          await ack();
          await sendStart(ctx);
          return;
        case 'close': {
          await ack();
          if (messageId != null) {
            const deleted = await ctx.api.deleteMessage(ctx.chatId, messageId);
            if (!deleted) await editHtml(ctx, messageId, '✖️');
          }
          return;
        }
        default:
          await ack();
          return;
      }
    }

    case 'nop': {
      await ack();
      return;
    }

    /* ------------------------------------------------ flows */
    case 'fl': {
      if (rest === 'skip') {
        const ok = await handleSkip(ctx);
        await ack(ok ? undefined : tr(ctx, 'misc.none'));
        return;
      }
      if (rest === 'abort') {
        const had = await abortFlow(ctx);
        await ack();
        const html = tr(ctx, had ? 'cmd.flow.cancelled' : 'cmd.btn.expired');
        if (messageId != null) await editHtml(ctx, messageId, html);
        else await sendHtml(ctx, html);
        return;
      }
      await ack();
      return;
    }

    case 'pr': {
      const protocol = rest;
      if (!['openai', 'anthropic', 'responses'].includes(protocol)) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      if (messageId == null) {
        await ack(tr(ctx, 'cmd.btn.expired'));
        return;
      }
      await chooseProtocol(ctx, protocol, messageId);
      await ack();
      return;
    }

    /* ------------------------------------------------ settings */
    case 'sl': {
      if (rest !== 'en' && rest !== 'fa') {
        await ack();
        return;
      }
      const msg = await changeLanguage(ctx, rest, messageId);
      await ack(msg);
      return;
    }

    case 'sg': {
      if (rest === 'set') {
        await setPending(ctx, { kind: 'github_token' });
        await sendHtml(ctx, tr(ctx, 'set.github_prompt'), { replyMarkup: promptKeyboard(ctx.lang, false) });
        await ack();
        return;
      }
      if (rest === 'del') {
        await deleteSecret(ctx.db, ctx.ownerId, 'github_token');
        await ack(tr(ctx, 'set.github_removed'));
        if (messageId != null) await showSettingsMenu(ctx, messageId);
        return;
      }
      await ack();
      return;
    }

    /* ------------------------------------------------ providers */
    case 'pa': {
      if (rest === 'add') {
        await ack();
        await startProviderAdd(ctx);
        return;
      }
      await ack();
      return;
    }

    case 'pt': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await ack(tr(ctx, 'prov.testing', { name: provider.name }));
      await testProvider(ctx, provider);
      return;
    }

    case 'pd': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await setDefaultProvider(ctx.db, ctx.ownerId, provider.id);
      await ack(tr(ctx, 'prov.default_set', { name: provider.name }));
      if (messageId != null) await showProviders(ctx, messageId);
      return;
    }

    case 'px': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await ack();
      await sendHtml(ctx, tr(ctx, 'prov.delete_confirm', { name: htmlEscape(provider.name) }), {
        replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `pdx:${provider.id}`),
      });
      return;
    }

    case 'pdx': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      if (provider.is_default === 1) {
        const others = (await listProviders(ctx.db, ctx.ownerId)).filter((p) => p.id !== provider.id);
        await deleteProvider(ctx.db, ctx.ownerId, provider.id);
        if (others.length) await setDefaultProvider(ctx.db, ctx.ownerId, others[0]!.id);
      } else {
        await deleteProvider(ctx.db, ctx.ownerId, provider.id);
      }
      const html = tr(ctx, 'prov.deleted', { name: htmlEscape(provider.name) });
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack();
      return;
    }

    case 'ak': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await setPending(ctx, { kind: 'apikey', providerId: provider.id });
      const html = tr(ctx, 'flow.apikey_for', { name: htmlEscape(provider.name) });
      const kb = promptKeyboard(ctx.lang, true);
      if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: kb });
      else await sendHtml(ctx, html, { replyMarkup: kb });
      await ack();
      return;
    }

    case 'bu': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await setPending(ctx, { kind: 'baseurl', providerId: provider.id });
      const html = tr(ctx, 'flow.baseurl_for', { name: htmlEscape(provider.name) });
      const kb: InlineKeyboard = { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] };
      if (messageId != null) await editHtml(ctx, messageId, html, { replyMarkup: kb });
      else await sendHtml(ctx, html, { replyMarkup: kb });
      await ack();
      return;
    }

    /* ------------------------------------------------ model picker */
    case 'mp': {
      await showProviderModels(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'mf': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await ack(tr(ctx, 'model.fetching'));
      if (!provider.enabled) {
        await sendHtml(ctx, tr(ctx, 'eng.provider_missing'));
        return;
      }
      await fetchModelsAndShow(ctx, provider, 'session', undefined, messageId);
      return;
    }

    case 'mi':
    case 'ami': {
      const idx = Number.parseInt(rest, 10);
      await ack();
      await applyModelPick(ctx, idx, messageId);
      return;
    }

    case 'mm': {
      const row = await getModel(ctx.db, ctx.ownerId, rest);
      if (!row) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      const provider = await getProvider(ctx.db, ctx.ownerId, row.provider_id);
      if (!provider || provider.enabled !== 1) {
        await ack(tr(ctx, 'eng.provider_missing'), true);
        return;
      }
      const { session } = await ensureSession(ctx);
      await updateSession(ctx.db, ctx.ownerId, session.id, { provider_id: provider.id, model_id: row.model_id });
      await rememberModel(ctx.db, ctx.ownerId, provider.id, row.model_id, { touch: true });
      const html = modelSelectedHtml(ctx, row.model_id, provider.name);
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack(tr(ctx, 'model.selected', { model: row.model_id, provider: provider.name }));
      return;
    }

    case 'mc': {
      if (rest === 'pick') {
        await showCustomProviderPicker(ctx, messageId);
        await ack();
        return;
      }
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await ack();
      await startCustomModel(ctx, provider, 'session');
      return;
    }

    case 'mt': {
      const provider = await getProvider(ctx.db, ctx.ownerId, rest);
      if (!provider) {
        await ack(tr(ctx, 'prov.not_found', { name: rest }), true);
        return;
      }
      await ack();
      await startCustomModel(ctx, provider, 'session');
      return;
    }

    case 'mrst': {
      const { session } = await ensureSession(ctx);
      await updateSession(ctx.db, ctx.ownerId, session.id, { provider_id: null, model_id: null });
      const html = tr(ctx, 'model.reset');
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack(tr(ctx, 'model.reset'));
      return;
    }

    /* ------------------------------------------------ agents */
    case 'ag': {
      await switchAgent(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'ae': {
      await showAgentEditor(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'ai': {
      const agent = await getAgent(ctx.db, ctx.ownerId, rest);
      if (!agent) {
        await ack(tr(ctx, 'agent.pick_agent_first'), true);
        return;
      }
      await setPending(ctx, { kind: 'agent_prompt', agentId: agent.id });
      await sendHtml(ctx, tr(ctx, 'agent.prompt_ask', { name: htmlEscape(agent.name) }), {
        replyMarkup: { inline_keyboard: [[btn(tr(ctx, 'btn.cancel'), 'fl:abort')]] },
      });
      await ack();
      return;
    }

    case 'at': {
      await showAgentTools(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'et': {
      const agentId = parts[0] ?? '';
      const toolName = parts[1] ?? '';
      if (!TOOL_NAMES.includes(toolName as (typeof TOOL_NAMES)[number])) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
      if (!agent) {
        await ack(tr(ctx, 'agent.pick_agent_first'), true);
        return;
      }
      let current: string[] = [];
      try {
        const parsed = JSON.parse(agent.tools);
        if (Array.isArray(parsed)) current = parsed.filter((v): v is string => typeof v === 'string');
      } catch {
        current = [];
      }
      const next = current.includes(toolName) ? current.filter((n) => n !== toolName) : [...current, toolName];
      const ordered = TOOL_NAMES.filter((n) => next.includes(n));
      await updateAgent(ctx.db, agentId, { tools: JSON.stringify(ordered) });
      await showAgentTools(ctx, agentId, messageId);
      await ack(tr(ctx, 'agent.tools_saved', { name: agent.name }));
      return;
    }

    case 'am': {
      await showAgentModelProviders(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'ap': {
      const agentId = parts[0] ?? '';
      const providerId = parts[1] ?? '';
      const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
      const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
      if (!agent || !provider) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      await ack(tr(ctx, 'model.fetching'));
      await fetchModelsAndShow(ctx, provider, 'agent', agentId, messageId);
      return;
    }

    case 'ac': {
      const agentId = parts[0] ?? '';
      const providerId = parts[1] ?? '';
      const agent = await getAgent(ctx.db, ctx.ownerId, agentId);
      const provider = await getProvider(ctx.db, ctx.ownerId, providerId);
      if (!agent || !provider) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      await ack();
      await startCustomModel(ctx, provider, 'agent', agentId);
      return;
    }

    case 'amr': {
      const agent = await getAgent(ctx.db, ctx.ownerId, rest);
      if (!agent) {
        await ack(tr(ctx, 'agent.pick_agent_first'), true);
        return;
      }
      await updateAgent(ctx.db, rest, { provider_id: null, model_id: null });
      await showAgentEditor(ctx, rest, messageId);
      await ack(tr(ctx, 'model.reset_agent'));
      return;
    }

    case 'ar': {
      const agent = await getAgent(ctx.db, ctx.ownerId, rest);
      if (!agent) {
        await ack(tr(ctx, 'agent.pick_agent_first'), true);
        return;
      }
      await sendHtml(ctx, tr(ctx, 'agent.reset_confirm', { name: htmlEscape(agent.name) }), {
        replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.reset_agent_confirm'), `arx:${agent.id}`),
      });
      await ack();
      return;
    }

    case 'arx': {
      const agent = await restoreAgentDefaults(ctx, rest);
      if (!agent) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      const html = tr(ctx, 'agent.reset_done', { name: htmlEscape(agent.name) });
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack(tr(ctx, 'agent.reset_done', { name: agent.name }));
      return;
    }

    /* ------------------------------------------------ skills */
    case 'ki': {
      await refreshSkillDetail(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'kt': {
      const skill = await getSkill(ctx.db, ctx.ownerId, rest);
      if (!skill) {
        await ack(tr(ctx, 'skill.not_found', { name: rest }), true);
        return;
      }
      const enable = skill.enabled !== 1;
      await setSkillFlag(ctx.db, ctx.ownerId, skill.id, 'enabled', enable);
      await refreshSkillDetail(ctx, skill.id, messageId);
      await ack(tr(ctx, enable ? 'skill.enabled' : 'skill.disabled', { name: skill.name || skill.id }));
      return;
    }

    case 'ka': {
      const skill = await getSkill(ctx.db, ctx.ownerId, rest);
      if (!skill) {
        await ack(tr(ctx, 'skill.not_found', { name: rest }), true);
        return;
      }
      const on = skill.auto_activate !== 1;
      await setSkillFlag(ctx.db, ctx.ownerId, skill.id, 'auto_activate', on);
      await refreshSkillDetail(ctx, skill.id, messageId);
      await ack(tr(ctx, on ? 'skill.auto_on' : 'skill.auto_off', { name: skill.name || skill.id }));
      return;
    }

    case 'ks': {
      const msg = await toggleSkillInChat(ctx, rest);
      await refreshSkillDetail(ctx, rest, messageId);
      await ack(msg);
      return;
    }

    case 'ku': {
      const skill = await getSkill(ctx.db, ctx.ownerId, rest);
      if (!skill) {
        await ack(tr(ctx, 'skill.not_found', { name: rest }), true);
        return;
      }
      if (!ctx.budget.canAfford(10)) {
        await ack(tr(ctx, 'misc.budget_low'), true);
        return;
      }
      const token = await githubTokenOf(ctx);
      try {
        const message = await updateSkill({ db: ctx.db, cfg: ctx.cfg, ownerId: ctx.ownerId, skill, budget: ctx.budget, token });
        await refreshSkillDetail(ctx, skill.id, messageId);
        await ack(`🔄 ${message}`);
      } catch (error) {
        const reason = safeErrorText(error, [token, ...ctxSecrets(ctx)], 170);
        await ack(`⚠️ ${reason}`, true);
      }
      return;
    }

    case 'kx': {
      const skill = await getSkill(ctx.db, ctx.ownerId, rest);
      if (!skill) {
        await ack(tr(ctx, 'skill.not_found', { name: rest }), true);
        return;
      }
      if (skill.source === 'builtin') {
        await ack(tr(ctx, 'skill.builtin_remove_hint'), true);
        return;
      }
      await sendHtml(ctx, tr(ctx, 'skill.remove_confirm', { name: htmlEscape(skill.name || skill.id) }), {
        replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `kdx:${skill.id}`),
      });
      await ack();
      return;
    }

    case 'kdx': {
      const skill = await getSkill(ctx.db, ctx.ownerId, rest);
      if (!skill) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      if (skill.source === 'builtin') {
        await ack(tr(ctx, 'skill.builtin_remove_hint'), true);
        return;
      }
      await deleteSkill(ctx.db, ctx.ownerId, skill.id);
      const html = tr(ctx, 'skill.removed', { name: htmlEscape(skill.name || skill.id) });
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack();
      return;
    }

    /* ------------------------------------------------ projects */
    case 'po': {
      const project = await getProject(ctx.db, ctx.ownerId, rest);
      if (!project) {
        await ack(tr(ctx, 'proj.open_not_found', { name: rest }), true);
        return;
      }
      await openProjectByRow(ctx, project, messageId);
      await ack();
      return;
    }

    case 'pl': {
      await showProjectFiles(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'pc': {
      await showProjectChanges(ctx, rest, messageId);
      await ack();
      return;
    }

    case 'pn': {
      if (rest === 'new') {
        await setPending(ctx, { kind: 'project_new' });
        await sendHtml(ctx, tr(ctx, 'proj.new_ask'), { replyMarkup: promptKeyboard(ctx.lang, false) });
        await ack();
        return;
      }
      await ack();
      return;
    }

    case 'pdel': {
      const project = await getProject(ctx.db, ctx.ownerId, rest);
      if (!project) {
        await ack(tr(ctx, 'proj.open_not_found', { name: rest }), true);
        return;
      }
      await sendHtml(ctx, tr(ctx, 'proj.delete_confirm', { name: htmlEscape(project.name) }), {
        replyMarkup: confirmKeyboard(ctx.lang, tr(ctx, 'btn.confirm_delete'), `pdelx:${project.id}`),
      });
      await ack();
      return;
    }

    case 'pdelx': {
      const project = await getProject(ctx.db, ctx.ownerId, rest);
      if (!project) {
        await ack(tr(ctx, 'cmd.btn.expired'), true);
        return;
      }
      await deleteProject(ctx.db, ctx.ownerId, project.id);
      if (ctx.settings.active_project_id === project.id) {
        await updateSettings(ctx.db, String(ctx.chatId), { active_project_id: null });
        ctx.settings.active_project_id = null;
        const session = await ensureSession(ctx);
        if (session.session.project_id) {
          await updateSession(ctx.db, ctx.ownerId, session.session.id, { project_id: null });
        }
      }
      const html = tr(ctx, 'proj.deleted', { name: htmlEscape(project.name) });
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack();
      return;
    }

    /* ------------------------------------------------ sessions */
    case 'so': {
      const session = await getSession(ctx.db, ctx.ownerId, rest);
      if (!session) {
        await ack(tr(ctx, 'sess.not_found'), true);
        return;
      }
      await switchSessionByRow(ctx, session, messageId);
      await ack();
      return;
    }

    case 'sn': {
      if (rest === 'new') {
        await ack();
        await startNewSession(ctx);
        return;
      }
      await ack();
      return;
    }

    case 'sdx': {
      const session = await getSession(ctx.db, ctx.ownerId, rest);
      if (!session) {
        await ack(tr(ctx, 'sess.not_found'), true);
        return;
      }
      const result = await deleteSessionCompletely(ctx, session);
      if (result === 'busy') {
        await ack(tr(ctx, 'sess.busy'), true);
        return;
      }
      const html = tr(ctx, 'sess.deleted', { title: htmlEscape(clip(session.title, 46)) });
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack();
      return;
    }

    case 'scx': {
      const session = await getSession(ctx.db, ctx.ownerId, rest);
      if (!session) {
        await ack(tr(ctx, 'sess.not_found'), true);
        return;
      }
      const result = await clearSessionMessages(ctx, session.id);
      if (result === 'busy') {
        await ack(tr(ctx, 'sess.busy'), true);
        return;
      }
      const html = tr(ctx, 'sess.cleared', { title: htmlEscape(clip(session.title, 46)) });
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack();
      return;
    }

    /* ------------------------------------------------ memory */
    case 'md': {
      const removed = await deleteMemory(ctx.db, ctx.ownerId, rest);
      await showMemoryMenu(ctx, messageId);
      await ack(removed ? tr(ctx, 'mem.forgotten', { id: rest }) : tr(ctx, 'mem.forget_none', { id: rest }));
      return;
    }

    case 'mcl': {
      if (rest === 'yes') {
        const count = await clearMemories(ctx.db, ctx.ownerId);
        const html = tr(ctx, 'mem.cleared', { count });
        if (messageId != null) await editHtml(ctx, messageId, html);
        else await sendHtml(ctx, html);
        await ack(tr(ctx, 'mem.cleared', { count }));
        return;
      }
      const html = tr(ctx, 'misc.cancelled');
      if (messageId != null) await editHtml(ctx, messageId, html);
      else await sendHtml(ctx, html);
      await ack();
      return;
    }

    /* ------------------------------------------------ approvals */
    case 'apr': {
      const changed = await handleApproval(ctx, rest, 'approved', messageId);
      await ack(tr(ctx, changed ? 'eng.approved_note' : 'cmd.btn.expired'));
      return;
    }

    case 'deny': {
      const changed = await handleApproval(ctx, rest, 'denied', messageId);
      await ack(tr(ctx, changed ? 'eng.denied_note' : 'cmd.btn.expired'));
      return;
    }

    default: {
      await ack();
      return;
    }
  }
}

/* Imports kept for type completeness of the callback surface. */
void BudgetExceededError;
void pendingOf;
void clearPending;
