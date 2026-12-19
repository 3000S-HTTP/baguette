import { vi } from 'vitest';
import { createTestDb, type SqliteD1Database } from './d1.js';
import { Budget } from '../../src/core/budget.js';
import { Db } from '../../src/core/db.js';
import { SecretBox } from '../../src/core/crypto.js';
import { resolveConfig, type Env, type ResolvedConfig } from '../../src/env.js';
import { ensureBootstrap, resetBootstrapCache } from '../../src/db/bootstrap.js';
import {
  agentTools,
  createProvider,
  createRunWithUserMessage,
  createSession,
  getAgent,
  getSettings,
  runStateOf,
} from '../../src/db/repo.js';
import type { AgentRow, RunRow, SessionRow, SettingsRow } from '../../src/db/types.js';
import { newId } from '../../src/core/db.js';
import { listSkills } from '../../src/skills/manager.js';
import { computeSkillState, parseSessionActiveSkills } from '../../src/agent/skillContext.js';
import type { ToolContext } from '../../src/tools/types.js';
import { TelegramApi } from '../../src/telegram/api.js';
import type { TgCtx } from '../../src/telegram/context.js';
import { guessLanguage } from '../../src/telegram/i18n.js';

export const TEST_OWNER_ID = '555001';
export const TEST_BOT_TOKEN = '123456789:TEST_BOT_TOKEN_abcdefghijklmnop';
export const TEST_WEBHOOK_SECRET = 'test_webhook_secret_1234567890abcdef';
export const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
export const TEST_TELEGRAM_BASE = 'https://telegram.test';
export const TEST_PROVIDER_BASE = 'https://ai.test/v1';
export const TEST_API_KEY = 'sk-test-secret-key-0123456789';

export function makeEnv(db: SqliteD1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    TELEGRAM_OWNER_ID: TEST_OWNER_ID,
    MASTER_ENCRYPTION_KEY: TEST_MASTER_KEY,
    TELEGRAM_API_BASE: TEST_TELEGRAM_BASE,
    BAGUETTE_MAX_STEPS: '8',
    BAGUETTE_SLICE_MS: '20000',
    BAGUETTE_SUBREQUEST_BUDGET: '42',
    ...overrides,
  };
}

export type Harness = {
  d1: SqliteD1Database;
  env: Env;
  cfg: ResolvedConfig;
  box: SecretBox;
  budget: Budget;
  db: Db;
  settings: SettingsRow;
  ownerId: string;
};

/** Creates a migrated in-memory D1 database, bootstraps the owner and returns shared services. */
export async function createHarness(overrides: Partial<Env> = {}, opts: { budget?: number } = {}): Promise<Harness> {
  resetBootstrapCache();
  const d1 = createTestDb();
  const env = makeEnv(d1, overrides);
  const cfg = resolveConfig(env);
  const box = await SecretBox.fromBase64(cfg.masterKey);
  const budget = new Budget(opts.budget ?? cfg.subrequestBudget);
  const db = new Db(d1, budget);
  await ensureBootstrap(db, cfg.ownerId);
  const settings = await getSettings(db, cfg.ownerId);
  if (!settings) throw new Error('bootstrap did not create settings');
  return { d1, env, cfg, box, budget, db, settings, ownerId: cfg.ownerId };
}

/** Builds a Telegram handler context the same way the webhook does. */
export async function makeTgCtx(h: Harness, opts: { language?: 'en' | 'fa'; budget?: Budget } = {}): Promise<TgCtx> {
  const budget = opts.budget ?? new Budget(42);
  const db = new Db(h.env.DB, budget);
  const settings = (await getSettings(db, h.ownerId)) ?? h.settings;
  if (opts.language) {
    settings.language = opts.language;
    await db.run('UPDATE settings SET language = ? WHERE owner_id = ?', opts.language, h.ownerId);
  }
  const api = new TelegramApi({ botToken: h.cfg.botToken, apiBase: h.cfg.telegramApiBase }, budget);
  return {
    env: h.env,
    cfg: h.cfg,
    budget,
    db,
    box: h.box,
    api,
    lang: opts.language ?? (settings.language === 'fa' ? 'fa' : guessLanguage(undefined)),
    ownerId: h.ownerId,
    chatId: h.ownerId,
    settings,
  };
}

export type FetchCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  rawBody: BodyInit | null | undefined;
  json: <T = any>() => T;
};

export type FetchRoute = (call: FetchCall) => Response | undefined | Promise<Response | undefined>;

function headersToObject(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((v, k) => (out[k.toLowerCase()] = v));
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[String(k).toLowerCase()] = String(v);
    return out;
  }
  for (const [k, v] of Object.entries(headers as Record<string, string>)) out[k.toLowerCase()] = String(v);
  return out;
}

export function bodyToString(body: BodyInit | null | undefined): string {
  if (body === null || body === undefined) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  return '';
}

/** Stubs global fetch with a router. Unmatched URLs reject loudly so tests never hit the network. */
export function installFetch(routes: FetchRoute[]): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const call: FetchCall = {
      url,
      method,
      headers: headersToObject(init?.headers),
      body: bodyToString(init?.body),
      rawBody: init?.body,
      json: <T = any>() => JSON.parse(bodyToString(init?.body)) as T,
    };
    for (const route of routes) {
      const response = await route(call);
      if (response) return response;
    }
    throw new Error(`Unexpected fetch in test: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn as unknown as ReturnType<typeof vi.fn>;
}

export function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function textResponse(text: string, status = 200, contentType = 'text/plain; charset=utf-8'): Response {
  return new Response(text, { status, headers: { 'content-type': contentType } });
}

export type RecordedTgCall = { method: string; params: any };

/** Fake Telegram Bot API server. Records every call and replies like the real API. */
export class FakeTelegram {
  calls: RecordedTgCall[] = [];
  nextMessageId = 1000;
  /** Optional hook to override a method's reply. Return null to fall back to the default OK reply. */
  override: ((method: string, params: any) => Response | null) | null = null;

  methods(name: string): RecordedTgCall[] {
    return this.calls.filter((c) => c.method === name);
  }

  lastText(): string {
    const sends = this.methods('sendMessage');
    return sends.length ? String(sends[sends.length - 1]!.params.text ?? '') : '';
  }

  allTexts(): string[] {
    return this.calls
      .filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText')
      .map((c) => String(c.params.text ?? c.params.caption ?? ''));
  }

  route: FetchRoute = async (call) => {
    const prefix = `${TEST_TELEGRAM_BASE}/bot${TEST_BOT_TOKEN}/`;
    if (!call.url.startsWith(prefix)) return undefined;
    const method = call.url.slice(prefix.length).split('?')[0]!;
    let params: any = {};
    if (call.body) params = JSON.parse(call.body);
    else if (typeof FormData !== 'undefined' && call.rawBody instanceof FormData) {
      params = {
        chat_id: call.rawBody.get('chat_id'),
        caption: call.rawBody.get('caption') ?? undefined,
        parse_mode: call.rawBody.get('parse_mode') ?? undefined,
      };
      const doc = call.rawBody.get('document');
      if (doc && typeof doc === 'object' && typeof (doc as Blob).text === 'function') {
        params.document = { name: (doc as File).name, content: await (doc as Blob).text(), type: (doc as Blob).type };
      }
    }
    this.calls.push({ method, params });
    const custom = this.override?.(method, params) ?? null;
    if (custom) return custom;
    if (method === 'sendMessage' || method === 'sendDocument') {
      const message_id = this.nextMessageId++;
      return jsonResponse({ ok: true, result: { message_id, chat: { id: params.chat_id ?? TEST_OWNER_ID }, text: params.text } });
    }
    if (method === 'editMessageText') {
      return jsonResponse({ ok: true, result: { message_id: params.message_id, chat: { id: params.chat_id } } });
    }
    if (method === 'answerCallbackQuery' || method === 'deleteMessage' || method === 'sendChatAction') {
      return jsonResponse({ ok: true, result: true });
    }
    return jsonResponse({ ok: true, result: { message_id: this.nextMessageId++ } });
  };
}

export function telegramUpdate(updateId: number, text: string, extra: { userId?: number; chatId?: number; languageCode?: string } = {}) {
  const userId = extra.userId ?? Number(TEST_OWNER_ID);
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: userId, is_bot: false, first_name: 'Owner', language_code: extra.languageCode ?? 'en' },
      chat: { id: extra.chatId ?? Number(TEST_OWNER_ID), type: 'private' },
      date: Math.floor(Date.now() / 1000),
      text,
    },
  };
}

export function callbackUpdate(updateId: number, data: string, messageId = 500, extra: { userId?: number; chatId?: number } = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cbq-${updateId}`,
      from: { id: extra.userId ?? Number(TEST_OWNER_ID), first_name: 'Owner', language_code: 'en' },
      message: { message_id: messageId, chat: { id: extra.chatId ?? Number(TEST_OWNER_ID), type: 'private' }, text: 'menu' },
      data,
    },
  };
}

/* ----------------------------------------------------------- run fixtures */

export async function addTestProvider(
  h: Harness,
  opts: {
    protocol?: 'openai' | 'anthropic' | 'responses';
    baseUrl?: string;
    apiKey?: string | null;
    model?: string | null;
    headers?: Record<string, string>;
    isDefault?: boolean;
    name?: string;
    temperature?: number | null;
    maxTokens?: number | null;
  } = {},
): Promise<string> {
  const apiKeyEnc = opts.apiKey === null ? null : await h.box.seal(opts.apiKey ?? TEST_API_KEY);
  const headersEnc = opts.headers ? await h.box.seal(JSON.stringify(opts.headers)) : null;
  return createProvider(h.db, h.ownerId, {
    name: opts.name ?? 'TestAI',
    protocol: opts.protocol ?? 'openai',
    base_url: opts.baseUrl ?? TEST_PROVIDER_BASE,
    api_key_enc: apiKeyEnc,
    headers_enc: headersEnc,
    default_model: opts.model === undefined ? 'test-model' : opts.model,
    temperature: opts.temperature ?? null,
    max_tokens: opts.maxTokens ?? null,
    is_default: opts.isDefault ?? true,
  });
}

export type RunFixture = {
  run: RunRow;
  session: SessionRow;
  agent: AgentRow;
  providerId: string | null;
};

/** Creates (or reuses) a session and a queued run with one user message. */
export async function startTestRun(
  h: Harness,
  userText: string,
  opts: {
    providerId?: string | null;
    modelId?: string | null;
    agentId?: string;
    language?: 'en' | 'fa';
    maxSteps?: number;
    session?: SessionRow | null;
    projectId?: string | null;
    title?: string;
  } = {},
): Promise<RunFixture> {
  const db = h.db;
  const agent = (await getAgent(db, h.ownerId, opts.agentId ?? 'general'))!;
  let session = opts.session ?? null;
  if (!session) {
    session = await createSession(db, h.ownerId, {
      title: opts.title ?? 'Test session',
      agent_id: agent.id,
      provider_id: opts.providerId ?? null,
      model_id: opts.modelId ?? null,
      project_id: opts.projectId ?? null,
    });
  }
  const created = await createRunWithUserMessage(
    db,
    {
      id: newId('run', 10),
      owner_id: h.ownerId,
      session_id: session.id,
      chat_id: h.ownerId,
      agent_id: agent.id,
      provider_id: opts.providerId ?? null,
      model_id: opts.modelId ?? null,
      project_id: opts.projectId ?? null,
      language: opts.language ?? 'en',
      max_steps: opts.maxSteps ?? 8,
    },
    { id: session.id, message_count: session.message_count, title: session.title },
    userText,
  );
  return { run: created.run, session: { ...session, message_count: created.nextMessageCount }, agent, providerId: opts.providerId ?? null };
}

/** Builds a ToolContext for unit tests (no running engine loop). */
export async function makeToolContext(h: Harness, fx: RunFixture, extra: Partial<ToolContext> = {}, budget?: Budget): Promise<ToolContext> {
  const b = budget ?? new Budget(42);
  const db = new Db(h.env.DB, b);
  const state = runStateOf(fx.run);
  if (!Array.isArray(state.loadedSkills)) state.loadedSkills = [];
  if (!Array.isArray(state.outgoing)) state.outgoing = [];
  if (!Array.isArray(state.events)) state.events = [];
  const skills = await listSkills(db, h.ownerId);
  const ctx: ToolContext = {
    env: h.env,
    cfg: h.cfg,
    db,
    budget: b,
    box: h.box,
    ownerId: h.ownerId,
    run: fx.run,
    session: fx.session,
    agent: fx.agent,
    project: null,
    language: 'en',
    state,
    plan: [],
    githubToken: null,
    skillState: {
      sessionActive: [],
      runLoaded: [],
      autoMatched: [],
      active: [],
      restricting: [],
      unrestricted: true,
      effectiveTools: agentTools(fx.agent),
    },
    outgoing: state.outgoing as ToolContext['outgoing'],
    refreshSkills: async () => {
      ctx.skillState = computeSkillState({
        agent: fx.agent,
        agentToolNames: agentTools(fx.agent),
        sessionActiveSkills: parseSessionActiveSkills(fx.session),
        runLoadedSkills: state.loadedSkills ?? [],
        skills,
        autoMatched: state.autoMatched ?? [],
      });
    },
    applySkillToggle: async () => ({ changed: false, note: 'not used in unit test' }),
  };
  await ctx.refreshSkills();
  return Object.assign(ctx, extra);
}

/** Inserts an extra row into a table for test setup. */
export async function insertProviderRow(h: Harness, id: string, name: string, encryptedKey: string | null): Promise<void> {
  const now = new Date().toISOString();
  await h.db.run(
    `INSERT INTO providers (id, owner_id, name, protocol, base_url, api_key_enc, headers_enc, default_model, temperature, max_tokens, enabled, is_default, created_at, updated_at)
     VALUES (?, ?, ?, 'openai', ?, ?, NULL, 'test-model', NULL, NULL, 1, 1, ?, ?)`,
    id,
    h.ownerId,
    name,
    TEST_PROVIDER_BASE,
    encryptedKey,
    now,
    now,
  );
}

/** A minimal OpenAI-compatible provider reply with either text or tool calls. */
export function openAiText(text: string): Response {
  return jsonResponse({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

export function openAiToolCalls(calls: Array<{ id?: string; name: string; arguments: string | Record<string, unknown> }>, text = ''): Response {
  return jsonResponse({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text || null,
          tool_calls: calls.map((c, i) => ({
            id: c.id ?? `call_${i + 1}`,
            type: 'function',
            function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments) },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
}
