import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/core/budget.js';
import type { Env, ExecutionContext } from '../src/env.js';
import { handleTelegramWebhook, processUpdate, verifyWebhookSecret, WEBHOOK_SECRET_HEADER } from '../src/telegram/webhook.js';
import { handleFetch, healthResponse } from '../src/index.js';
import { TelegramApi } from '../src/telegram/api.js';
import { t } from '../src/telegram/i18n.js';
import { parseCommand } from '../src/telegram/commands.js';
import { handleCallback } from '../src/telegram/callbacks.js';
import { setPending } from '../src/telegram/context.js';
import {
  getApproval,
  getAgent,
  getProvider,
  getRun,
  getSession,
  getSettings,
  listApprovalsForRun,
  listProviders,
  updateAgent,
  updateRun,
  updateSettings,
} from '../src/db/repo.js';
import { getSkill, listSkills, rowTools } from '../src/skills/manager.js';
import { createProject, getFileRow, getProject, listProjects, putFile } from '../src/workspace/service.js';
import { saveMemory } from '../src/memory/service.js';
import { BUILTIN_AGENTS } from '../src/agent/profiles.js';
import type { ApprovalRow, RunRow, SessionRow } from '../src/db/types.js';
import {
  addTestProvider,
  callbackUpdate,
  createHarness,
  FakeTelegram,
  installFetch,
  jsonResponse,
  makeTgCtx,
  openAiText,
  openAiToolCalls,
  telegramUpdate,
  textResponse,
  TEST_API_KEY,
  TEST_BOT_TOKEN,
  TEST_OWNER_ID,
  TEST_PROVIDER_BASE,
  TEST_TELEGRAM_BASE,
  TEST_WEBHOOK_SECRET,
  type FetchCall,
  type FetchRoute,
  type Harness,
  type RecordedTgCall,
} from './helpers/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ helpers */

function makeExecCtx(): ExecutionContext & { pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  };
}

function webhookRequest(
  update: unknown,
  opts: { secret?: string | null; method?: string; rawBody?: string } = {},
): Request {
  const method = opts.method ?? 'POST';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const secret = opts.secret === undefined ? TEST_WEBHOOK_SECRET : opts.secret;
  if (secret !== null) headers[WEBHOOK_SECRET_HEADER] = secret;
  return new Request('https://baguette.test/telegram/webhook', {
    method,
    headers,
    body: method === 'POST' ? (opts.rawBody ?? JSON.stringify(update)) : undefined,
  });
}

function createBot(h: Harness) {
  const tg = new FakeTelegram();
  let nextUpdateId = 1;
  return {
    tg,
    /** The update/message id the next bot.text()/bot.callback() call will use. */
    peekId: () => nextUpdateId,
    async text(text: string, extra: { languageCode?: string; userId?: number; chatId?: number } = {}, budget = new Budget(42)) {
      const id = nextUpdateId++;
      await processUpdate(h.env, h.cfg, telegramUpdate(id, text, extra) as any, budget);
      return id;
    },
    async callback(data: string, messageId = 500, extra: { userId?: number; chatId?: number } = {}, budget = new Budget(42)) {
      const id = nextUpdateId++;
      await processUpdate(h.env, h.cfg, callbackUpdate(id, data, messageId, extra) as any, budget);
      return id;
    },
    raw(update: unknown, budget = new Budget(42)) {
      return processUpdate(h.env, h.cfg, update as any, budget);
    },
  };
}

type Bot = ReturnType<typeof createBot>;

async function setupBot(
  opts: {
    env?: Partial<Env>;
    provider?: boolean;
    script?: Array<(call: FetchCall) => Response | Promise<Response>>;
    routes?: FetchRoute[];
  } = {},
) {
  const h = await createHarness(opts.env);
  const bot = createBot(h);
  const providerCalls: FetchCall[] = [];
  const script = [...(opts.script ?? [])];
  if (opts.provider !== false) await addTestProvider(h);
  installFetch([
    bot.tg.route,
    (call) => {
      if (call.url.startsWith(TEST_PROVIDER_BASE)) {
        providerCalls.push(call);
        const next = script.shift();
        if (!next) throw new Error('No scripted provider response left');
        return next(call);
      }
      return undefined;
    },
    ...(opts.routes ?? []),
  ]);
  return { h, bot, tg: bot.tg, providerCalls, script };
}

async function pendingState(h: Harness): Promise<any> {
  const raw = (await getSettings(h.db, h.ownerId))!.pending_state;
  return raw ? JSON.parse(raw) : null;
}

async function latestWaitingRun(h: Harness, sessionId: string): Promise<RunRow> {
  const run = await h.db.first<RunRow>(
    "SELECT * FROM runs WHERE session_id = ? AND status = 'waiting_approval' ORDER BY rowid DESC LIMIT 1",
    sessionId,
  );
  if (!run) throw new Error('expected a run waiting for approval');
  return run;
}

function inlineButtons(call: { params: any }): Array<{ text: string; callback_data?: string }> {
  const rows = call.params?.reply_markup?.inline_keyboard ?? [];
  return rows.flat();
}

/** Reconstructs the message_id FakeTelegram returned for a recorded sendMessage/sendDocument call. */
function messageIdOf(tg: FakeTelegram, call: RecordedTgCall): number {
  let n = 0;
  for (const c of tg.calls) {
    if (c.method === 'sendMessage' || c.method === 'sendDocument') {
      if (c === call) return 1000 + n;
      n++;
    }
  }
  throw new Error('call did not create a message');
}

const MANUAL_SKILL = `---
name: telegram-helper
description: Created from the Telegram chat.
allowed-tools: calc json_query
---
# Telegram helper

Use calc for arithmetic and json_query for JSON.
`;

const GITHUB_SKILL = `---
name: Release Notes Writer
description: Turns merged pull requests into tidy release notes.
version: 0.1.0
allowed-tools: [file_read, calc]
---
# Release Notes Writer

Group changes into Added / Changed / Fixed sections.
`;

/* ================================================================== worker */

describe('worker entry, /health and webhook authentication', () => {
  it('routes /health, / and unknown paths without leaking secrets', async () => {
    const h = await createHarness();
    const exec = makeExecCtx();

    const health = await handleFetch(new Request('https://baguette.test/health'), h.env, exec);
    expect(health.status).toBe(200);
    const body = await health.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe('baguette');
    expect(body.owners).toBe(1);
    expect(body.features).toEqual(expect.arrayContaining(['multi-owner', 'live-narration']));
    expect(body.config).toEqual({
      TELEGRAM_BOT_TOKEN: true,
      TELEGRAM_WEBHOOK_SECRET: true,
      TELEGRAM_OWNER_ID: true,
      MASTER_ENCRYPTION_KEY: true,
      DB: true,
    });
    const rawHealth = JSON.stringify(body);
    expect(rawHealth).not.toContain(TEST_BOT_TOKEN);
    expect(rawHealth).not.toContain(TEST_WEBHOOK_SECRET);

    // Missing secrets -> 503 with names only.
    const degraded = healthResponse({ ...h.env, TELEGRAM_BOT_TOKEN: '', MASTER_ENCRYPTION_KEY: undefined });
    expect(degraded.status).toBe(503);
    const degradedBody = await degraded.json();
    expect(degradedBody.ok).toBe(false);
    expect(degradedBody.missing.sort()).toEqual(['MASTER_ENCRYPTION_KEY', 'TELEGRAM_BOT_TOKEN']);

    const root = await handleFetch(new Request('https://baguette.test/'), h.env, exec);
    expect(root.status).toBe(200);
    expect((await root.json()).routes).toContain('POST /telegram/webhook');
    expect((await handleFetch(new Request('https://baguette.test/health', { method: 'POST' }), h.env, exec)).status).toBe(405);
    expect((await handleFetch(new Request('https://baguette.test/nope'), h.env, exec)).status).toBe(404);

    // Webhook with incomplete configuration answers 503 and lists the missing variable names.
    const incomplete = await handleFetch(
      webhookRequest(telegramUpdate(1, '/start')),
      { ...h.env, TELEGRAM_OWNER_ID: '' },
      exec,
    );
    expect(incomplete.status).toBe(503);
    const inc = await incomplete.json();
    expect(inc.error).toBe('configuration_incomplete');
    expect(inc.missing).toEqual(['TELEGRAM_OWNER_ID']);

    // /telegram/webhook POST with valid config works through handleFetch too.
    const hook = await handleFetch(webhookRequest(telegramUpdate(2, '/start')), h.env, exec);
    expect(hook.status).toBe(200);
    expect(exec.pending).toHaveLength(1);
    await Promise.all(exec.pending);
  });

  it('verifies the webhook secret token and rejects bad requests', async () => {
    const s = await setupBot({ provider: false });
    expect(verifyWebhookSecret(webhookRequest({}), s.h.cfg)).toBe(true);
    expect(verifyWebhookSecret(webhookRequest({}, { secret: 'wrong-secret' }), s.h.cfg)).toBe(false);
    expect(verifyWebhookSecret(webhookRequest({}, { secret: null }), s.h.cfg)).toBe(false);

    const exec = makeExecCtx();
    expect((await handleTelegramWebhook(webhookRequest(null, { method: 'GET' }), s.h.env, exec, s.h.cfg)).status).toBe(405);
    expect((await handleTelegramWebhook(webhookRequest(telegramUpdate(1, '/start'), { secret: 'nope' }), s.h.env, exec, s.h.cfg)).status).toBe(403);
    expect((await handleTelegramWebhook(webhookRequest(telegramUpdate(1, '/start'), { secret: null }), s.h.env, exec, s.h.cfg)).status).toBe(403);
    expect((await handleTelegramWebhook(webhookRequest(null, { rawBody: '{oops' }), s.h.env, exec, s.h.cfg)).status).toBe(400);
    expect((await handleTelegramWebhook(webhookRequest({ message: {} }), s.h.env, exec, s.h.cfg)).status).toBe(400);
    expect(s.tg.calls).toHaveLength(0);
    expect(exec.pending).toHaveLength(0);

    // Valid request: 200 immediately, processing done in waitUntil.
    const ok = await handleTelegramWebhook(webhookRequest(telegramUpdate(5, '/start')), s.h.env, exec, s.h.cfg);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(exec.pending).toHaveLength(1);
    expect(s.tg.calls).toHaveLength(0); // not processed synchronously
    await Promise.all(exec.pending);
    expect(s.tg.calls.length).toBeGreaterThan(0);
    expect(s.tg.lastText()).toBe(t('en', 'start.text'));
    // Quick-action keyboard is attached.
    const buttons = inlineButtons(s.tg.methods('sendMessage')[0]!);
    expect(buttons.map((b) => b.callback_data)).toEqual(
      expect.arrayContaining(['qa:new', 'qa:model', 'qa:providers', 'qa:agent', 'qa:skills', 'qa:projects', 'qa:sessions', 'qa:memory', 'qa:status', 'qa:settings', 'qa:help']),
    );
  });
});

/* ============================================================ access control */

describe('processUpdate: owner-only access, dedupe and basic commands', () => {
  it('silently ignores non-owner traffic, group chats and foreign callbacks', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;

    await bot.raw(telegramUpdate(10, '/start', { userId: 999, chatId: 999 }));
    await bot.raw(telegramUpdate(11, '/start', { userId: 999 }));
    await bot.raw({
      update_id: 12,
      message: {
        message_id: 12,
        from: { id: Number(TEST_OWNER_ID), is_bot: false, first_name: 'Owner' },
        chat: { id: Number(TEST_OWNER_ID), type: 'group' },
        date: 0,
        text: '/start',
      },
    });
    await bot.raw(callbackUpdate(13, 'qa:providers', 500, { userId: 999 }));
    await bot.raw(callbackUpdate(14, 'qa:providers', 500, { chatId: 999 }));
    // Only the private message from the stranger gets the "not allowed" setup notice with its own id;
    // the mismatched private chat, group message and foreign callbacks are dropped silently.
    const rejections = tg.methods('sendMessage');
    expect(rejections).toHaveLength(1);
    expect(String(rejections[0]!.params.chat_id)).toBe('999');
    expect(rejections[0]!.params.text).toBe(t('en', 'misc.not_allowed', { id: '999' }));
    const seen = await h.db.all<{ update_id: number }>('SELECT update_id FROM processed_updates');
    expect(seen).toHaveLength(0);

    // Duplicate update ids are processed exactly once.
    await bot.raw(telegramUpdate(20, '/start'));
    expect(tg.methods('sendMessage')).toHaveLength(2);
    expect(tg.lastText()).toBe(t('en', 'start.text'));
    await bot.raw(telegramUpdate(20, '/start'));
    expect(tg.methods('sendMessage')).toHaveLength(2);

    // Unsupported (non-text) messages get a friendly reply.
    await bot.raw({
      update_id: 21,
      message: {
        message_id: 21,
        from: { id: Number(TEST_OWNER_ID), first_name: 'Owner' },
        chat: { id: Number(TEST_OWNER_ID), type: 'private' },
        date: 0,
      },
    });
    expect(tg.lastText()).toBe(t('en', 'misc.unsupported'));
  });

  it('detects Persian on first contact and answers with the Persian UI', async () => {
    const s = await setupBot({ provider: false });
    await s.bot.text('/start', { languageCode: 'fa' });
    expect((await getSettings(s.h.db, s.h.ownerId))!.language).toBe('fa');
    expect(s.tg.lastText()).toBe(t('fa', 'start.text'));
    // The language is not re-guessed on later updates.
    await s.bot.text('/start');
    expect(s.tg.lastText()).toBe(t('fa', 'start.text'));
  });

  it('lets a second allowlisted account share data while keeping its own chat state', async () => {
    const SECOND = '555002';
    const STRANGER = '555003';
    const s = await setupBot({
      env: { TELEGRAM_OWNER_ID: `${TEST_OWNER_ID}, ${SECOND}` },
      script: [() => openAiText('Hello from the shared workspace.'), () => openAiText('Independent reply.')],
    });
    const { h, bot, tg, providerCalls } = s;
    const asSecond = { userId: Number(SECOND), chatId: Number(SECOND) };
    // Diagnostics report the parsed owner count without revealing ids.
    expect((await healthResponse(h.env).json()).owners).toBe(2);

    // Primary account creates shared data.
    await bot.text('/project new Team Notes');
    const project = (await h.db.first<{ id: string }>('SELECT id FROM projects WHERE owner_id = ?', h.ownerId))!;
    expect(project).toBeTruthy();

    // Second account gets its own welcome, in its own chat, and sees the shared project.
    await bot.text('/start', asSecond);
    expect(String(tg.methods('sendMessage').at(-1)!.params.chat_id)).toBe(SECOND);
    await bot.text('/project list', asSecond);
    expect(tg.lastText()).toContain('Team Notes');
    expect(String(tg.methods('sendMessage').at(-1)!.params.chat_id)).toBe(SECOND);

    // It starts from the tenant's shared preferences but owns its settings row.
    const secondCreated = (await getSettings(h.db, SECOND))!;
    expect(secondCreated.active_project_id).toBe(project.id);
    expect((await getProject(h.db, h.ownerId, secondCreated.active_project_id!))?.name).toBe('Team Notes');

    // A task from the second account runs in the shared tenant and replies only to its chat.
    await bot.text('Hello agent', asSecond);
    expect(providerCalls).toHaveLength(1);
    const runsAfterSecond = await h.db.all<RunRow>('SELECT * FROM runs ORDER BY rowid ASC');
    expect(runsAfterSecond).toHaveLength(1);
    const run = runsAfterSecond[0]!;
    expect(run.owner_id).toBe(h.ownerId);
    expect(run.chat_id).toBe(SECOND);
    expect(run.status).toBe('completed');
    expect(run.result_text).toBe('Hello from the shared workspace.');
    const sharedSession = (await getSession(h.db, h.ownerId, run.session_id))!;
    expect(sharedSession.owner_id).toBe(h.ownerId);
    expect(String(tg.methods('sendMessage').at(-1)!.params.chat_id)).toBe(SECOND);
    expect(
      tg.methods('editMessageText').some((c) => String(c.params.chat_id) === SECOND && String(c.params.text).includes('Hello from the shared workspace.')),
    ).toBe(true);
    // The primary account did not receive the second account's reply.
    expect(tg.methods('sendMessage').every((c) => !(String(c.params.chat_id) === TEST_OWNER_ID && String(c.params.text).includes('Hello from the shared workspace.')))).toBe(true);

    // UI state is per chat: the second account switches to Persian without changing the tenant's language.
    await bot.callback('sl:fa', 500, asSecond);
    expect((await getSettings(h.db, SECOND))!.language).toBe('fa');
    expect((await getSettings(h.db, h.ownerId))!.language).toBe('en');

    // Pending wizards are per chat: a prompt started by the primary account does not consume the second account's text.
    await bot.text('/provider add');
    expect((await pendingState(h))?.kind).toBe('provider_add');
    await bot.text('Independent task', asSecond);
    expect(providerCalls).toHaveLength(2);
    expect((await pendingState(h))?.kind).toBe('provider_add');
    const runsAfterIndependent = await h.db.all<RunRow>('SELECT * FROM runs ORDER BY rowid ASC');
    expect(runsAfterIndependent).toHaveLength(2);
    expect(runsAfterIndependent[1]!.chat_id).toBe(SECOND);
    expect(runsAfterIndependent[1]!.session_id).toBe(run.session_id);
    expect(runsAfterIndependent[1]!.result_text).toBe('Independent reply.');

    // A third, non-allowlisted account gets no access; it only receives the private helper notice
    // containing its own numeric id so the owner can add it if desired.
    const callsBeforeStranger = tg.calls.length;
    await bot.text('let me in', { userId: Number(STRANGER), chatId: Number(STRANGER) });
    expect(tg.calls.length).toBe(callsBeforeStranger + 1);
    const notice = tg.methods('sendMessage').at(-1)!;
    expect(String(notice.params.chat_id)).toBe(STRANGER);
    expect(notice.params.text).toBe(t('en', 'misc.not_allowed', { id: STRANGER }));
    expect(await h.db.all('SELECT * FROM runs')).toHaveLength(2);
  });

  it('serves help, status, settings, tools, skills, agents and unknown commands', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;
    expect(parseCommand('/start')).toEqual({ cmd: 'start', args: '' });
    expect(parseCommand('/skill@MyBot install acme/skills')).toEqual({ cmd: 'skill', args: 'install acme/skills' });
    expect(parseCommand('plain text')).toBeNull();
    expect(parseCommand('/')).toBeNull();

    await bot.text('/help');
    expect(tg.lastText()).toBe(t('en', 'help.text'));

    await bot.text('/status');
    const status = tg.lastText();
    expect(status).toContain(t('en', 'status.title'));
    expect(status).toContain('General Agent');
    expect(status).toContain(t('en', 'status.run_none'));

    await bot.text('/settings');
    expect(tg.lastText()).toContain(t('en', 'set.title'));
    expect(inlineButtons(tg.methods('sendMessage').at(-1)!).map((b) => b.callback_data)).toEqual(
      expect.arrayContaining(['sl:en', 'sl:fa', 'sg:set', 'sg:del', 'qa:providers']),
    );

    await bot.text('/tools');
    const tools = tg.lastText();
    expect(tools).toContain('Tools available to');
    expect(tools).toContain('<code>file_read</code>');
    expect(tools).toContain('<code>calc</code>');
    expect(tools).toContain('<code>web_search</code>');

    await bot.text('/skills');
    const skillsText = tg.lastText();
    expect(skillsText).toContain(t('en', 'skills.title'));
    for (const slug of ['github', 'web-research', 'coding', 'debugging', 'python', 'javascript', 'cloudflare', 'file-management']) {
      expect(skillsText).toContain(slug);
    }

    await bot.text('/skill show github');
    const detail = tg.lastText();
    expect(detail).toContain('github');
    expect(detail).toContain('Source: built-in');
    expect(inlineButtons(tg.methods('sendMessage').at(-1)!).map((b) => b.callback_data)).toEqual(
      expect.arrayContaining(['kt:github', 'ks:github', 'ka:github', 'ku:github', 'kx:github']),
    );

    // /skill enable | disable | use | unuse
    await bot.text('/skill disable python');
    expect(tg.lastText()).toBe(t('en', 'skill.disabled', { name: 'python' }));
    await bot.text('/skill enable python');
    expect(tg.lastText()).toBe(t('en', 'skill.enabled', { name: 'python' }));
    await bot.text('/skill use python');
    expect(tg.lastText()).toBe(t('en', 'skill.used', { name: 'python' }));
    const settings = (await getSettings(h.db, h.ownerId))!;
    const session = (await getSession(h.db, h.ownerId, settings.active_session_id!))!;
    expect(JSON.parse(session.active_skills)).toEqual(['python']);
    await bot.text('/skill unuse python');
    expect(tg.lastText()).toBe(t('en', 'skill.unused', { name: 'python' }));

    await bot.text('/agent');
    expect(tg.lastText()).toContain(t('en', 'agent.title'));
    const agentButtons = inlineButtons(tg.methods('sendMessage').at(-1)!);
    expect(agentButtons.map((b) => b.callback_data)).toEqual(
      expect.arrayContaining(['ag:coding', 'ag:research', 'ag:debug', 'ag:github', 'ag:custom']),
    );
    expect(agentButtons.map((b) => b.text).join('\n')).toContain('Coding Agent');

    // /model with no providers explains what to do.
    await bot.text('/model');
    expect(tg.lastText()).toBe(t('en', 'model.no_providers'));
    await bot.text('/apikey');
    expect(tg.lastText()).toBe(t('en', 'model.no_providers'));
    await bot.text('/baseurl');
    expect(tg.lastText()).toBe(t('en', 'model.no_providers'));
    await bot.text('/provider');
    expect(tg.lastText()).toContain(t('en', 'prov.title'));
    expect(inlineButtons(tg.methods('sendMessage').at(-1)!).map((b) => b.callback_data)).toContain('pa:add');
    await bot.text('/provider add');
    expect(tg.lastText()).toBe(t('en', 'flow.name'));
    await bot.text('/cancel');
    expect(tg.lastText()).toBe(t('en', 'cancel.flow'));
    expect(await pendingState(h)).toBeNull();

    await bot.text('/definitely_not_a_command');
    expect(tg.lastText()).toBe(t('en', 'cmd.unknown'));
  });
});

/* ================================================================ chat / runs */

describe('processUpdate: plain text runs the agent end-to-end', () => {
  it('creates a session + run, executes the agent and delivers the formatted answer', async () => {
    const s = await setupBot({ script: [() => openAiText('Hello **owner** from BAGUETTE!')] });
    const { h, bot, tg } = s;

    await bot.text('Hello BAGUETTE');
    const settings = (await getSettings(h.db, h.ownerId))!;
    expect(settings.active_session_id).toBeTruthy();
    const session = (await getSession(h.db, h.ownerId, settings.active_session_id!))!;
    expect(session.title).toBe('Hello BAGUETTE');
    expect(session.message_count).toBe(2);

    const run = (await h.db.first<RunRow>('SELECT * FROM runs WHERE session_id = ?', session.id))!;
    expect(run.status).toBe('completed');
    expect(run.result_text).toBe('Hello **owner** from BAGUETTE!');
    expect(s.providerCalls).toHaveLength(1);
    expect(s.providerCalls[0]!.url).toBe(`${TEST_PROVIDER_BASE}/chat/completions`);
    expect(s.providerCalls[0]!.json().messages.at(-1)).toEqual({ role: 'user', content: 'Hello BAGUETTE' });

    // Live narration: task accepted, model step, final placeholder — then the placeholder is edited with the formatted final answer.
    const runSends = tg.methods('sendMessage');
    expect(runSends).toHaveLength(3);
    expect(runSends[0]!.params.text).toContain('Task accepted');
    expect(runSends[1]!.params.text).toContain('Step 1/8');
    expect(runSends[2]!.params.text).toContain('writing the final answer');
    const finalEdit = tg.methods('editMessageText').at(-1)!;
    expect(finalEdit.params.message_id).toBe(messageIdOf(tg, runSends[2]!));
    expect(finalEdit.params.text).toContain('Hello <b>owner</b> from BAGUETTE!');

    // While the previous run is still active, new messages are rejected politely.
    const nowIso = new Date().toISOString();
    await h.db.run(
      "INSERT INTO runs (id, owner_id, session_id, chat_id, agent_id, status, language, max_steps, step_count, cancel_requested, state_json, created_at, updated_at) VALUES ('run_busy', ?, ?, ?, 'general', 'running', 'en', 8, 0, 0, '{}', ?, ?)",
      h.ownerId,
      session.id,
      h.ownerId,
      nowIso,
      nowIso,
    );
    await h.db.run("UPDATE runs SET lease_owner = 'other', lease_until = ? WHERE id = 'run_busy'", Date.now() + 60_000);
    await bot.text('One more thing');
    expect(tg.lastText()).toBe(t('en', 'eng.busy'));
    expect(s.providerCalls).toHaveLength(1);
  });

  it('rejects a new plain-text task with a friendly message when no provider is configured', async () => {
    const s = await setupBot({ provider: false });
    await s.bot.text('Hello without a provider');
    const run = (await s.h.db.first<RunRow>('SELECT * FROM runs ORDER BY rowid DESC LIMIT 1'))!;
    expect(run.status).toBe('failed');
    expect(run.result_text).toContain('No AI provider is configured yet');
    const finalEdit = s.tg.methods('editMessageText').at(-1)!;
    expect(finalEdit.params.text).toContain('No AI provider is configured yet');
    // Task-accepted narration, then the final-answer placeholder edited into the friendly error.
    const sends = s.tg.methods('sendMessage');
    expect(sends).toHaveLength(2);
    expect(sends[0]!.params.text).toContain('Task accepted');
    expect(sends[1]!.params.text).toContain('writing the final answer');
    expect(finalEdit.params.message_id).toBe(messageIdOf(s.tg, sends[1]!));
  });
});

describe('processUpdate: /new, /cancel and pending-flow expiry', () => {
  it('/new starts a separate session with an optional title and /cancel stops both flows and runs', async () => {
    const s = await setupBot({ script: [() => openAiText('never called')] });
    const { h, bot, tg } = s;

    // Nothing to cancel yet.
    await bot.text('/cancel');
    expect(tg.lastText()).toBe(t('en', 'cancel.none'));

    // /new <title>
    await bot.text('/new Project planning');
    expect(tg.lastText()).toContain('Project planning');
    const settings = (await getSettings(h.db, h.ownerId))!;
    const session = (await getSession(h.db, h.ownerId, settings.active_session_id!))!;
    expect(session.title).toBe('Project planning');

    // A queued run on the active session is cancelled by /cancel (the engine slice runs with cancel_requested=1).
    const queuedAt = new Date().toISOString();
    await h.db.run(
      "INSERT INTO runs (id, owner_id, session_id, chat_id, agent_id, status, language, max_steps, step_count, cancel_requested, state_json, created_at, updated_at) VALUES ('run_q', ?, ?, ?, 'general', 'queued', 'en', 8, 0, 0, '{}', ?, ?)",
      h.ownerId,
      session.id,
      h.ownerId,
      queuedAt,
      queuedAt,
    );
    await bot.text('/cancel');
    const texts = tg.allTexts().join('\n');
    expect(texts).toContain(t('en', 'cancel.requested'));
    expect(texts).toContain('cancelled by the owner');
    const cancelled = (await getRun(h.db, 'run_q'))!;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancel_requested).toBe(1);
    expect(s.providerCalls).toHaveLength(0);

    // /cancel also closes an input prompt.
    await bot.text('/project new');
    expect((await pendingState(h))?.kind).toBe('project_new');
    await bot.text('/cancel');
    expect(tg.lastText()).toBe(t('en', 'cancel.flow'));
    expect(await pendingState(h)).toBeNull();
  });

  it('expires stale pending input instead of treating the text as a task', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;
    const ctx = await makeTgCtx(h);
    await setPending(ctx, { kind: 'skill_manual' }, -5_000); // already expired

    await bot.text('some text that should not start a run');
    expect(tg.lastText()).toBe(t('en', 'cmd.flow.expired'));
    expect(await pendingState(h)).toBeNull();
    expect(await h.db.first('SELECT id FROM runs LIMIT 1')).toBeNull();
    expect(tg.lastText()).not.toContain('Working');
  });

  it('does not throw and sends nothing when the invocation budget is exhausted', async () => {
    const s = await setupBot({ provider: false });
    // Hard limit 4: dedupe + bootstrap + settings consume all subrequests before any reply can be sent.
    await processUpdate(s.h.env, s.h.cfg, telegramUpdate(1, '/start') as any, new Budget(4, 4));
    expect(s.tg.calls).toHaveLength(0);
    const seen = await s.h.db.all<{ update_id: number }>('SELECT update_id FROM processed_updates');
    expect(seen.map((r) => r.update_id)).toEqual([1]);
  });
});

/* ============================================================ provider flow */

describe('provider onboarding and credentials', () => {
  it('walks through the full provider-add wizard, deletes secret messages and stores encrypted values', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;

    await bot.callback('pa:add');
    expect(tg.lastText()).toBe(t('en', 'flow.name'));
    expect((await pendingState(h)).step).toBe('name');

    // Invalid name (too long) keeps the flow at the same step.
    await bot.text('x'.repeat(50));
    expect(tg.lastText()).toBe(t('en', 'flow.invalid_name'));
    expect((await pendingState(h)).step).toBe('name');

    await bot.text('My Gateway');
    expect(tg.lastText()).toBe(t('en', 'flow.baseurl'));
    expect((await pendingState(h)).step).toBe('baseurl');

    // Plain http:// is rejected for non-loopback hosts.
    await bot.text('http://api.example.com/v1');
    expect(tg.lastText()).toContain('Base URL must use https://');
    expect(tg.lastText()).toContain('Send the Base URL again');
    expect(tg.lastText()).not.toContain('{reason}');
    expect((await pendingState(h)).step).toBe('baseurl');

    await bot.text('https://api.example.com/v1/');
    expect(tg.lastText()).toBe(t('en', 'flow.protocol'));
    expect((await pendingState(h)).step).toBe('protocol');

    // Protocol is chosen with an inline button that edits the prompt message.
    await bot.callback('pr:openai', 777);
    const protocolEdit = tg.methods('editMessageText').find((c) => c.params.message_id === 777)!;
    expect(protocolEdit).toBeTruthy();
    expect(protocolEdit.params.text).toBe(t('en', 'flow.apikey'));
    expect((await pendingState(h)).step).toBe('apikey');

    // A too-short key is still deleted from the chat immediately.
    const badKeyMsgId = bot.peekId();
    await bot.text('short');
    expect(tg.methods('deleteMessage').some((c) => c.params.message_id === badKeyMsgId)).toBe(true);
    expect(tg.lastText()).toBe(t('en', 'flow.invalid_key'));
    expect((await pendingState(h)).step).toBe('apikey');

    // Valid key: message deleted, stored encrypted, never echoed.
    const keyMsgId = bot.peekId();
    await bot.text(TEST_API_KEY);
    expect(tg.methods('deleteMessage').some((c) => c.params.message_id === keyMsgId)).toBe(true);
    expect(tg.lastText()).toBe(t('en', 'flow.headers'));
    expect((await pendingState(h)).step).toBe('headers');

    await bot.text('X-Tenant: acme\nX-Env: test');
    expect(tg.lastText()).toBe(t('en', 'flow.model'));
    expect((await pendingState(h)).step).toBe('model');

    await bot.text('gpt-4o-mini');
    expect(tg.lastText()).toBe(t('en', 'flow.temperature'));
    expect((await pendingState(h)).step).toBe('temperature');

    // Skip temperature, then send max tokens to finish.
    await bot.callback('fl:skip');
    expect(tg.lastText()).toBe(t('en', 'flow.maxtokens'));
    expect((await pendingState(h)).step).toBe('maxtokens');

    await bot.text('1500');
    expect((await pendingState(h))).toBeNull();
    const created = tg.lastText();
    expect(created).toContain('My Gateway');
    expect(created).toContain('gpt-4o-mini');
    expect(created).toContain('https://api.example.com/v1');
    expect(created).toContain('1500');

    const providers = await listProviders(h.db, h.ownerId);
    expect(providers).toHaveLength(1);
    const provider = providers[0]!;
    expect(provider.name).toBe('My Gateway');
    expect(provider.protocol).toBe('openai');
    expect(provider.base_url).toBe('https://api.example.com/v1');
    expect(provider.default_model).toBe('gpt-4o-mini');
    expect(provider.temperature).toBeNull();
    expect(provider.max_tokens).toBe(1500);
    expect(provider.is_default).toBe(1);
    expect(provider.api_key_enc).toBeTruthy();
    expect(provider.api_key_enc).not.toContain(TEST_API_KEY);
    expect(await h.box.open(provider.api_key_enc!)).toBe(TEST_API_KEY);
    expect(JSON.parse((await h.box.open(provider.headers_enc!))!)).toEqual({ 'X-Tenant': 'acme', 'X-Env': 'test' });

    // No chat message or callback answer ever contains the secret.
    expect(tg.allTexts().join('\n')).not.toContain(TEST_API_KEY);
    expect(tg.methods('answerCallbackQuery').map((c) => String(c.params.text ?? '')).join('\n')).not.toContain(TEST_API_KEY);
    // Every inline callback was answered.
    expect(tg.methods('answerCallbackQuery').length).toBeGreaterThanOrEqual(3);
  });

  it('/apikey and /baseurl update an existing provider and delete the secret message', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;
    const providerId = await addTestProvider(h, { model: 'old-model' });
    const original = (await getProvider(h.db, h.ownerId, providerId))!;

    // Usage help when several providers exist and none is specified.
    await addTestProvider(h, { name: 'SecondAI', isDefault: false });
    await bot.text('/apikey');
    expect(tg.lastText()).toBe(t('en', 'flow.apikey_usage'));
    expect(inlineButtons(tg.methods('sendMessage').at(-1)!).map((b) => b.callback_data)).toEqual(
      expect.arrayContaining([`ak:${providerId}`]),
    );

    // /apikey <name> -> pending flow -> new key
    await bot.text('/apikey TestAI');
    expect(tg.lastText()).toBe(t('en', 'flow.apikey_for', { name: 'TestAI' }));
    expect((await pendingState(h)).kind).toBe('apikey');
    const newKey = 'sk-rotated-secret-key-1234567890';
    const keyMsgId = bot.peekId();
    await bot.text(newKey);
    expect(tg.methods('deleteMessage').some((c) => c.params.message_id === keyMsgId)).toBe(true);
    expect(tg.lastText()).toBe(t('en', 'flow.apikey_saved', { name: 'TestAI' }));
    expect(await pendingState(h)).toBeNull();
    const afterKey = (await getProvider(h.db, h.ownerId, providerId))!;
    expect(afterKey.api_key_enc).not.toBe(original.api_key_enc);
    expect(await h.box.open(afterKey.api_key_enc!)).toBe(newKey);
    expect(tg.allTexts().join('\n')).not.toContain(newKey);

    // /baseurl <name> -> pending flow -> invalid then valid URL
    await bot.text('/baseurl TestAI');
    expect(tg.lastText()).toBe(t('en', 'flow.baseurl_for', { name: 'TestAI' }));
    await bot.text('ftp://api.example.com/v1');
    expect(tg.lastText()).toContain('Base URL must use https://');
    expect((await pendingState(h)).kind).toBe('baseurl');
    await bot.text('https://api2.example.com/v1');
    expect(tg.lastText()).toContain('https://api2.example.com/v1');
    expect(await pendingState(h)).toBeNull();
    expect((await getProvider(h.db, h.ownerId, providerId))!.base_url).toBe('https://api2.example.com/v1');

    // /provider default <name> switches the default provider.
    await bot.text('/provider default SecondAI');
    expect(tg.lastText()).toBe(t('en', 'prov.default_set', { name: 'SecondAI' }));
    expect((await listProviders(h.db, h.ownerId)).find((p) => p.is_default === 1)!.name).toBe('SecondAI');

    // /baseurl with an unknown name reports clearly.
    await bot.text('/baseurl NoSuchProvider');
    expect(tg.lastText()).toBe(t('en', 'prov.not_found', { name: 'NoSuchProvider' }));
  });

  it('handles /apikey skip to clear a stored key', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;
    const providerId = await addTestProvider(h);
    await bot.text('/apikey TestAI');
    await bot.text('/skip');
    expect(tg.lastText()).toBe(t('en', 'flow.apikey_cleared', { name: 'TestAI' }));
    expect(await pendingState(h)).toBeNull();
    expect((await getProvider(h.db, h.ownerId, providerId))!.api_key_enc).toBeNull();
    expect(tg.methods('deleteMessage')).toHaveLength(0); // /skip is a command, not a secret message
  });
});

/* ======================================================= callbacks and menus */

describe('callback menus, language switch and confirm dialogs', () => {
  it('answers quick-action callbacks, closes menus and switches the UI language', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;

    await bot.callback('qa:providers', 501);
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.callback_query_id).toBe('cbq-1');
    expect(tg.methods('editMessageText').at(-1)!.params.message_id).toBe(501);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toContain(t('en', 'prov.title'));

    await bot.callback('qa:close', 501);
    expect(tg.methods('deleteMessage').at(-1)!.params.message_id).toBe(501);

    await bot.callback('nop', 501);
    expect(tg.lastText()).toBe('');
    await bot.callback('qa:unknown_action', 501);
    await bot.callback('zz:whatever', 501);
    // Every callback was acknowledged, none threw.
    expect(tg.methods('answerCallbackQuery').length).toBe(5);

    // Language switch through the settings inline keyboard.
    await bot.callback('sl:fa', 502);
    expect((await getSettings(h.db, h.ownerId))!.language).toBe('fa');
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toBe(t('fa', 'set.lang_changed'));
    const settingsEdit = tg.methods('editMessageText').at(-1)!;
    expect(settingsEdit.params.message_id).toBe(502);
    expect(settingsEdit.params.text).toContain(t('fa', 'set.title'));
    expect(inlineButtons(settingsEdit).map((b) => b.callback_data)).toEqual(expect.arrayContaining(['sl:en', 'sg:set']));

    await bot.text('/help');
    expect(tg.lastText()).toBe(t('fa', 'help.text'));

    await bot.callback('sl:en', 503);
    expect((await getSettings(h.db, h.ownerId))!.language).toBe('en');
    await bot.text('/help');
    expect(tg.lastText()).toBe(t('en', 'help.text'));
  });

  it('creates projects through the pn:new callback and validates the name', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;

    await bot.callback('pn:new');
    expect(tg.lastText()).toBe(t('en', 'proj.new_ask'));
    expect((await pendingState(h)).kind).toBe('project_new');

    await bot.text('x'.repeat(70));
    expect(tg.lastText()).toContain('at most 60 characters');
    expect((await pendingState(h)).kind).toBe('project_new');

    await bot.text('My First Project');
    expect(tg.lastText()).toBe(t('en', 'proj.created', { name: 'My First Project' }));
    expect(await pendingState(h)).toBeNull();
    const projects = await listProjects(h.db, h.ownerId);
    expect(projects.map((p) => p.name)).toEqual(['My First Project']);
    const settings = (await getSettings(h.db, h.ownerId))!;
    expect(settings.active_project_id).toBe(projects[0]!.id);
    const session = (await getSession(h.db, h.ownerId, settings.active_session_id!))!;
    expect(session.project_id).toBe(projects[0]!.id);

    // Project list and detail menus reflect the project.
    await bot.callback('qa:projects', 504);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toContain('My First Project');
    await bot.callback(`po:${projects[0]!.id}`, 504);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toContain('My First Project');

    // Deleting a project requires a confirmation button.
    await bot.callback(`pdel:${projects[0]!.id}`, 505);
    const confirm = tg.methods('sendMessage').at(-1)!;
    expect(confirm.params.text).toContain('My First Project');
    const confirmBtn = inlineButtons(confirm).find((b) => b.callback_data === `pdelx:${projects[0]!.id}`);
    expect(confirmBtn).toBeTruthy();
    await bot.callback(`pdelx:${projects[0]!.id}`, 505);
    expect(await getProject(h.db, h.ownerId, projects[0]!.id)).toBeNull();
    expect(tg.methods('editMessageText').at(-1)!.params.text).toBe(t('en', 'proj.deleted', { name: 'My First Project' }));
    expect((await getSettings(h.db, h.ownerId))!.active_project_id).toBeNull();
  });

  it('confirms provider deletion, agent reset, session deletion and memory clearing', async () => {
    const s = await setupBot();
    const { h, bot, tg } = s;
    const providerId = (await listProviders(h.db, h.ownerId))[0]!.id;

    // --- provider deletion: px -> confirm -> pdx
    await bot.callback(`px:${providerId}`);
    const providerConfirm = tg.methods('sendMessage').at(-1)!;
    expect(providerConfirm.params.text).toContain(t('en', 'prov.delete_confirm', { name: 'TestAI' }));
    expect(inlineButtons(providerConfirm).map((b) => b.callback_data)).toContain(`pdx:${providerId}`);
    expect(await getProvider(h.db, h.ownerId, providerId)).not.toBeNull();
    await bot.callback(`pdx:${providerId}`, 600);
    expect(await getProvider(h.db, h.ownerId, providerId)).toBeNull();
    expect(tg.methods('editMessageText').at(-1)!.params.text).toContain(t('en', 'prov.deleted', { name: 'TestAI' }));
    // Confirming a second time just reports an expired button.
    await bot.callback(`pdx:${providerId}`, 600);
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toBe(t('en', 'cmd.btn.expired'));

    // --- agent reset: ar -> confirm -> arx
    const general = BUILTIN_AGENTS.find((a) => a.id === 'general')!;
    await updateAgent(h.db, 'general', { system_prompt: 'Custom prompt that should be replaced', tools: '["calc"]' });
    await bot.callback('ar:general');
    const resetConfirm = tg.methods('sendMessage').at(-1)!;
    expect(resetConfirm.params.text).toContain(t('en', 'agent.reset_confirm', { name: 'General Agent' }));
    expect(inlineButtons(resetConfirm).map((b) => b.callback_data)).toContain('arx:general');
    await bot.callback('arx:general', 601);
    const restored = (await getAgent(h.db, h.ownerId, 'general'))!;
    expect(restored.system_prompt).toBe(general.system_prompt);
    expect(JSON.parse(restored.tools)).toEqual(general.tools);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toBe(t('en', 'agent.reset_done', { name: 'General Agent' }));

    // --- session deletion: /session delete -> confirm -> sdx
    await bot.text('/new Session to remove');
    const settingsAfterNew = (await getSettings(h.db, h.ownerId))!;
    const doomedId = settingsAfterNew.active_session_id!;
    await bot.text('/session delete');
    const sessionConfirm = tg.methods('sendMessage').at(-1)!;
    expect(sessionConfirm.params.text).toContain(t('en', 'sess.delete_confirm', { title: 'Session to remove' }));
    expect(inlineButtons(sessionConfirm).map((b) => b.callback_data)).toContain(`sdx:${doomedId}`);
    expect(await getSession(h.db, h.ownerId, doomedId)).not.toBeNull();
    await bot.callback(`sdx:${doomedId}`, 602);
    expect(await getSession(h.db, h.ownerId, doomedId)).toBeNull();
    expect((await getSettings(h.db, h.ownerId))!.active_session_id).toBeNull();
    expect(tg.methods('editMessageText').at(-1)!.params.text).toBe(t('en', 'sess.deleted', { title: 'Session to remove' }));

    // --- memory clear: /memory clear -> confirm -> mcl:yes
    await saveMemory(h.db, h.ownerId, { content: 'Owner prefers small pull requests', kind: 'preference', scope: 'global', source: 'owner' });
    await saveMemory(h.db, h.ownerId, { content: 'Project uses pnpm workspaces', kind: 'fact', scope: 'global', source: 'owner' });
    await bot.text('/memory clear');
    const memConfirm = tg.methods('sendMessage').at(-1)!;
    expect(memConfirm.params.text).toBe(t('en', 'mem.clear_confirm'));
    expect(inlineButtons(memConfirm).map((b) => b.callback_data)).toEqual(expect.arrayContaining(['mcl:yes', 'mcl:no']));
    await bot.callback('mcl:yes', 603);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toBe(t('en', 'mem.cleared', { count: 2 }));
    expect(await h.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE owner_id = ?', h.ownerId)).toEqual({ n: 0 });
  });

  it('toggles skill flags from the skill detail keyboard', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;
    await bot.callback('ki:web-research', 610);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toContain('web-research');
    expect((await getSkill(h.db, h.ownerId, 'web-research'))!.enabled).toBe(1);

    await bot.callback('kt:web-research', 610);
    expect((await getSkill(h.db, h.ownerId, 'web-research'))!.enabled).toBe(0);
    await bot.callback('kt:web-research', 610);
    expect((await getSkill(h.db, h.ownerId, 'web-research'))!.enabled).toBe(1);

    const autoBefore = (await getSkill(h.db, h.ownerId, 'web-research'))!.auto_activate;
    await bot.callback('ka:web-research', 610);
    expect((await getSkill(h.db, h.ownerId, 'web-research'))!.auto_activate).toBe(autoBefore === 1 ? 0 : 1);

    await bot.callback('ks:web-research', 610);
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toContain('active in this chat');
    // Built-in skills cannot be removed.
    await bot.callback('kx:github', 611);
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toBe(t('en', 'skill.builtin_remove_hint'));
    // Unknown skill reports not found with an alert.
    await bot.callback('ki:no-such-skill', 611);
    expect(tg.methods('editMessageText').at(-1)!.params.text).toBe(t('en', 'skill.not_found', { name: 'no-such-skill' }));
  });

  it('acknowledges with a busy alert when the callback budget is too low to do any work', async () => {
    const h = await createHarness();
    const tg = new FakeTelegram();
    installFetch([tg.route]);
    const ctx = await makeTgCtx(h, { budget: new Budget(4) });
    await handleCallback(ctx, {
      id: 'cbq-busy',
      from: { id: Number(TEST_OWNER_ID), first_name: 'Owner' },
      message: { message_id: 1, chat: { id: Number(TEST_OWNER_ID) } },
      data: 'qa:providers',
    });
    const answers = tg.methods('answerCallbackQuery');
    expect(answers).toHaveLength(1);
    expect(answers[0]!.params.callback_query_id).toBe('cbq-busy');
    expect(answers[0]!.params.text).toBe(t('en', 'misc.busy_button'));
    expect(answers[0]!.params.show_alert).toBe(true);
    expect(tg.methods('sendMessage')).toHaveLength(0);
    expect(tg.methods('editMessageText')).toHaveLength(0);
  });
});

/* ============================================================ manual skills */

describe('skills from Telegram', () => {
  it('/skill manual accepts SKILL.md text, stores it in D1 and reports invalid input', async () => {
    const s = await setupBot({ provider: false });
    const { h, bot, tg } = s;

    await bot.text('/skill manual');
    expect(tg.lastText()).toBe(t('en', 'skill.manual_ask'));
    expect((await pendingState(h)).kind).toBe('skill_manual');

    // Invalid skill: error is explained and the flow stays open for another attempt.
    await bot.text('this is not a SKILL.md file');
    expect(tg.lastText()).toContain('SKILL.md must start with YAML frontmatter');
    expect(tg.lastText()).toContain('Send a corrected SKILL.md');
    expect(tg.lastText()).not.toContain('{reason}');
    expect((await pendingState(h)).kind).toBe('skill_manual');

    await bot.text(MANUAL_SKILL);
    expect(await pendingState(h)).toBeNull();
    expect(tg.lastText()).toBe(t('en', 'skill.manual_installed', { name: 'telegram-helper', updated: 'new', warnings: '' }));
    const skill = (await getSkill(h.db, h.ownerId, 'telegram-helper'))!;
    expect(skill.source).toBe('manual');
    expect(skill.enabled).toBe(1);
    expect(skill.description).toBe('Created from the Telegram chat.');
    expect(rowTools(skill)).toEqual(['calc', 'json_query']);

    // The installed skill appears in /skills.
    await bot.text('/skills');
    expect(tg.lastText()).toContain('telegram-helper');
    // ...and can be enabled/disabled with the command.
    await bot.text('/skill disable telegram-helper');
    expect(tg.lastText()).toBe(t('en', 'skill.disabled', { name: 'telegram-helper' }));
    expect((await getSkill(h.db, h.ownerId, 'telegram-helper'))!.enabled).toBe(0);
  });

  it('/skill install owner/repo installs from GitHub through the command', async () => {
    const h = await createHarness({ GITHUB_API_BASE: 'https://gh.test', GITHUB_RAW_BASE: 'https://raw.test' });
    const bot = createBot(h);
    const commit = '3333333333333333333333333333333333333333';
    installFetch([
      bot.tg.route,
      (call) => {
        const u = new URL(call.url);
        if (u.origin === 'https://gh.test' && u.pathname === '/repos/acme/skills') {
          return jsonResponse({ full_name: 'acme/skills', default_branch: 'main', owner: { login: 'acme' } });
        }
        if (u.origin === 'https://gh.test' && u.pathname === '/repos/acme/skills/commits/main') {
          return jsonResponse({ sha: commit });
        }
        if (u.origin === 'https://gh.test' && u.pathname === `/repos/acme/skills/git/trees/${commit}`) {
          return jsonResponse({ truncated: false, tree: [{ path: 'skills/alpha/SKILL.md', type: 'blob', size: 500 }] });
        }
        if (u.origin === 'https://raw.test' && u.pathname === `/acme/skills/${commit}/skills/alpha/SKILL.md`) {
          return textResponse(GITHUB_SKILL);
        }
        return undefined;
      },
    ]);

    await bot.text('/skill install acme/skills');
    const installed = (await getSkill(h.db, h.ownerId, 'release-notes-writer'))!;
    expect(installed.source).toBe('github');
    expect(installed.source_commit).toBe(commit);
    expect(rowTools(installed)).toEqual(['file_read', 'calc']);
    const last = bot.tg.lastText();
    expect(last).toContain('acme/skills');
    expect(last).toContain('release-notes-writer');
    expect(last).toContain('Installed 1 skill(s)');
    // The install progress message and the final result were both sent.
    const messages = bot.tg.methods('sendMessage').map((c) => String(c.params.text));
    expect(messages.some((m) => m.includes('Installing skill from GitHub'))).toBe(true);

    // /skill list shows the new skill; /skill install without args prints usage.
    await bot.text('/skill install');
    expect(bot.tg.lastText()).toBe(t('en', 'skill.install_usage'));
    const all = await listSkills(h.db, h.ownerId);
    expect(all.some((sk) => sk.id === 'release-notes-writer')).toBe(true);
  });
});

/* ===================================================== approvals end-to-end */

describe('approval buttons end-to-end', () => {
  it('runs the engine from plain text, pauses for approval, and resumes on approve / deny callbacks', async () => {
    const s = await setupBot({
      script: [
        () => openAiToolCalls([{ id: 'del_tg', name: 'file_delete', arguments: { path: 'plan.txt', reason: 'obsolete' } }]),
        () => openAiText('Deleted plan.txt.'),
        () => openAiToolCalls([{ id: 'del_tg2', name: 'file_delete', arguments: { path: 'keep.txt' } }]),
        () => openAiText('Okay, I kept keep.txt.'),
      ],
    });
    const { h, bot, tg } = s;

    const project = await createProject(h.db, h.ownerId, { name: 'Telegram Approval' });
    for (const [path, content] of [
      ['plan.txt', 'old plan\n'],
      ['keep.txt', 'do not delete\n'],
    ] as const) {
      await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: path, content, action: 'create', source: 'user' });
    }
    const session = await h.db.first<SessionRow>(
      "SELECT * FROM sessions WHERE owner_id = ? ORDER BY rowid DESC LIMIT 1",
      h.ownerId,
    ).then(async (existing) => {
      if (existing) return existing;
      // createSession is imported lazily to keep the test setup readable.
      const { createSession } = await import('../src/db/repo.js');
      return createSession(h.db, h.ownerId, { title: 'Approval chat', agent_id: 'general', project_id: project.id });
    });
    expect(session.project_id).toBe(project.id);
    await updateSettings(h.db, h.ownerId, { active_session_id: session.id });

    /* ---------- run 1: approve ---------- */
    await bot.text('Please delete plan.txt');
    const run1 = await latestWaitingRun(h, session.id);
    expect(run1.status).toBe('waiting_approval');
    const approvals1 = await listApprovalsForRun(h.db, run1.id);
    expect(approvals1).toHaveLength(1);
    const apr1 = approvals1[0]!;
    expect(apr1.status).toBe('pending');
    expect(apr1.tool_name).toBe('file_delete');
    expect(apr1.summary).toContain('plan.txt');

    // Approval prompt with apr:/deny: buttons was sent.
    const prompt1 = tg.methods('sendMessage').find((c) => inlineButtons(c).some((b) => b.callback_data === `apr:${apr1.id}`))!;
    expect(prompt1).toBeTruthy();
    const prompt1Id = messageIdOf(tg, prompt1);
    expect(prompt1Id).toBeGreaterThanOrEqual(1000);
    expect(inlineButtons(prompt1).map((b) => b.callback_data)).toEqual([`apr:${apr1.id}`, `deny:${apr1.id}`]);
    expect(await getFileRow(h.db, project.id, 'plan.txt')).not.toBeNull(); // not deleted before approval
    expect(s.providerCalls).toHaveLength(1);

    await bot.callback(`apr:${apr1.id}`, prompt1Id);
    // The approval message was edited with the approved note and the callback was answered.
    const approvalEdit1 = tg.methods('editMessageText').find((c) => c.params.message_id === prompt1Id)!;
    expect(approvalEdit1).toBeTruthy();
    expect(approvalEdit1.params.text).toContain('file_delete');
    expect(approvalEdit1.params.text).toContain(t('en', 'eng.approved_note'));
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toBe(t('en', 'eng.approved_note'));

    const done1 = (await getRun(h.db, run1.id))!;
    expect(done1.status).toBe('completed');
    expect(done1.result_text).toBe('Deleted plan.txt.');
    expect((await getApproval(h.db, apr1.id))!.status).toBe('approved');
    expect(await getFileRow(h.db, project.id, 'plan.txt')).toBeNull();
    expect(s.providerCalls).toHaveLength(2);
    // Final answer replaced the progress message.
    const finalTexts1 = tg.methods('editMessageText').map((c) => String(c.params.text));
    expect(finalTexts1.some((txt) => txt.includes('Deleted plan.txt.'))).toBe(true);
    // Tapping the same button again does nothing (already decided).
    await bot.callback(`apr:${apr1.id}`, prompt1Id);
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toBe(t('en', 'cmd.btn.expired'));
    expect(s.providerCalls).toHaveLength(2);

    /* ---------- run 2: deny ---------- */
    await bot.text('Now delete keep.txt');
    const run2 = await latestWaitingRun(h, session.id);
    expect(run2.id).not.toBe(run1.id);
    const apr2 = (await listApprovalsForRun(h.db, run2.id))[0]!;
    const prompt2 = tg.methods('sendMessage').find((c) => inlineButtons(c).some((b) => b.callback_data === `deny:${apr2.id}`))!;
    expect(prompt2).toBeTruthy();
    const prompt2Id = messageIdOf(tg, prompt2);
    expect(s.providerCalls).toHaveLength(3);

    await bot.callback(`deny:${apr2.id}`, prompt2Id);
    const done2 = (await getRun(h.db, run2.id))!;
    expect(done2.status).toBe('completed');
    expect(done2.result_text).toBe('Okay, I kept keep.txt.');
    expect((await getApproval(h.db, apr2.id))!.status).toBe('denied');
    expect(await getFileRow(h.db, project.id, 'keep.txt')).not.toBeNull(); // denied -> file survived
    expect(s.providerCalls).toHaveLength(4);
    // The model received an explicit denial as the tool result.
    const lastRequest = s.providerCalls[3]!.json();
    const toolMsg = lastRequest.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'del_tg2');
    expect(toolMsg).toBeTruthy();
    expect(toolMsg.content).toContain('denied by the owner');
    const approvalEdit2 = tg.methods('editMessageText').find((c) => c.params.message_id === prompt2Id)!;
    expect(approvalEdit2.params.text).toContain(t('en', 'eng.denied_note'));
    expect(tg.methods('answerCallbackQuery').at(-1)!.params.text).toBe(t('en', 'eng.denied_note'));
  });
});

/* ================================================================ TelegramApi */

describe('TelegramApi transport', () => {
  it('sendDocument uploads multipart form data with a sanitized filename and caption', async () => {
    const calls: FetchCall[] = [];
    installFetch([
      (call) => {
        if (!call.url.startsWith(`${TEST_TELEGRAM_BASE}/bot${TEST_BOT_TOKEN}/`)) return undefined;
        calls.push(call);
        return jsonResponse({ ok: true, result: { message_id: 55, chat: { id: Number(TEST_OWNER_ID) } } });
      },
    ]);
    const api = new TelegramApi({ botToken: TEST_BOT_TOKEN, apiBase: TEST_TELEGRAM_BASE });
    const msg = await api.sendDocument(TEST_OWNER_ID, 'weird/name?.txt', 'hello file\n', 'caption <b>x</b>', 42);
    expect(msg.message_id).toBe(55);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe(`${TEST_TELEGRAM_BASE}/bot${TEST_BOT_TOKEN}/sendDocument`);
    expect(call.rawBody).toBeInstanceOf(FormData);
    const form = call.rawBody as FormData;
    expect(form.get('chat_id')).toBe(String(TEST_OWNER_ID));
    expect(form.get('reply_to_message_id')).toBe('42');
    expect(form.get('caption')).toBe('caption <b>x</b>');
    expect(form.get('parse_mode')).toBe('HTML');
    const doc = form.get('document') as File;
    expect(doc.name).toBe('weird_name_.txt');
    expect(doc.type).toContain('text/plain');
    expect(await doc.text()).toBe('hello file\n');

    // Path separators become underscores, empty filenames fall back to file.txt and long captions are clipped.
    await api.sendDocument(TEST_OWNER_ID, '///', 'x', 'c'.repeat(2000));
    const form2 = calls[1]!.rawBody as FormData;
    expect((form2.get('document') as File).name).toBe('___');
    expect(String(form2.get('caption')).length).toBe(900);
    await api.sendDocument(TEST_OWNER_ID, '', 'x');
    const form3 = calls[2]!.rawBody as FormData;
    expect((form3.get('document') as File).name).toBe('file.txt');
  });

  it('redacts the bot token from transport and API errors', async () => {
    let mode: 'http500' | 'apierror' | 'garbage' = 'http500';
    installFetch([
      (call) => {
        if (!call.url.startsWith(`${TEST_TELEGRAM_BASE}/bot${TEST_BOT_TOKEN}/`)) return undefined;
        if (mode === 'http500') return new Response('oops', { status: 500 });
        if (mode === 'apierror') {
          return jsonResponse({ ok: false, error_code: 400, description: `Bad Request: token ${TEST_BOT_TOKEN} is invalid` }, 400);
        }
        return new Response('not json', { status: 200 });
      },
    ]);
    const api = new TelegramApi({ botToken: TEST_BOT_TOKEN, apiBase: TEST_TELEGRAM_BASE });
    await expect(api.sendMessage(TEST_OWNER_ID, 'x')).rejects.toThrow(/non-JSON \(HTTP 500\)/);
    mode = 'apierror';
    await expect(api.sendMessage(TEST_OWNER_ID, 'x')).rejects.toThrow(/HTTP 400|failed \(400\)/);
    try {
      await api.sendMessage(TEST_OWNER_ID, 'x');
      throw new Error('expected failure');
    } catch (error) {
      const text = (error as Error).message;
      expect(text).not.toContain(TEST_BOT_TOKEN);
      expect(text).toContain('[redacted]');
    }
    mode = 'garbage';
    await expect(api.sendMessage(TEST_OWNER_ID, 'x')).rejects.toThrow(/non-JSON \(HTTP 200\)/);
  });
});
