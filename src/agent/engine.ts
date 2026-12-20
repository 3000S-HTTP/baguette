import type { D1PreparedStatement, Env, ResolvedConfig } from '../env.js';
import { Budget, BudgetExceededError } from '../core/budget.js';
import { Db, newId, nowIso, parseJson } from '../core/db.js';
import { SecretBox, randomToken } from '../core/crypto.js';
import { logError, redact, safeErrorText } from '../core/redact.js';
import { clip } from '../core/text.js';
import { escapeHtml, formatFinalChunks, stripTelegramHtml } from '../telegram/format.js';
import { TelegramApi, TelegramError } from '../telegram/api.js';
import { t } from '../telegram/i18n.js';
import {
  acquireRunLease,
  appendMessages,
  createApproval,
  expirePendingApprovals,
  getAgent,
  getProject,
  getRecentMessages,
  getRun,
  getSecret,
  getSession,
  listApprovalsForRun,
  listProviders,
  messageInsertStatements,
  releaseRunLease,
  runStateOf,
  runUpdateStatement,
  type NewMessage,
  type RunPatch,
} from '../db/repo.js';
import type {
  AgentRow,
  ApprovalRow,
  Language,
  MessageRow,
  PlanStep,
  ProjectRow,
  ProviderRow,
  RunEvent,
  RunRow,
  RunState,
  SessionRow,
  SkillRow,
  ToolCallRecord,
} from '../db/types.js';
import {
  ProviderError,
  type ChatResult,
  type ProviderImage,
  type ProviderMessage,
  type ResolvedProvider,
} from '../providers/types.js';
import { getImageAttachmentsForMessages } from '../media/store.js';
import { callProvider as callProviderFn } from '../providers/registry.js';
import { listSkills } from '../skills/manager.js';
import { prepareToolCall, providerToolSpecs, runToolSafely } from '../tools/registry.js';
import type { SkillState, ToolContext, ToolExecutionResult, OutgoingFile } from '../tools/types.js';
import { buildProviderMessages, buildSystemPrompt, parseToolCalls, type ContextMemory } from './context.js';
import {
  computeSkillState,
  matchAutoSkills,
  parseSessionActiveSkills,
  skillAllowedForAgent,
} from './skillContext.js';
import { retrieveMemoriesForContext } from '../memory/service.js';
import { listFileRows } from '../workspace/service.js';

const LEASE_MS = 90_000;
const MAX_CALLS_PER_STEP = 12;
const MAX_EVENTS = 10;
const MAX_TOOL_RESULT_CHARS = 28_000;
const MAX_PROVIDER_RETRIES = 2;
/** Minimum spacing between live narration messages so Telegram does not rate-limit bursts. */
const NARRATION_MIN_GAP_MS = 300;
/** Caps for details shown in narration messages (Telegram allows ~4 KB per message). */
const NARRATION_ARGS_MAX = 700;
const NARRATION_RESULT_MAX = 700;
const NARRATION_TEXT_MAX = 600;
/** RunEvent kinds are persisted for diagnostics; narration messages are sent separately. */

/** Rough minimum number of subrequests a tool may need; used to defer execution before it can be cut off mid-way. */
const TOOL_BUDGET_ESTIMATE: Record<string, number> = {
  github_import: 12,
  github_repo_info: 4,
  github_read_file: 5,
  github_list_issues: 4,
  github_create_issue: 7,
  github_put_file: 8,
  web_search: 9,
  web_fetch: 4,
  file_write: 6,
  file_edit: 6,
  file_patch: 6,
  file_delete: 6,
  file_send: 4,
  env_capabilities: 2,
  update_plan: 2,
  skill_list: 3,
  skill_load: 4,
  skill_unload: 4,
  memory_save: 4,
  memory_search: 4,
  skill_create: 6,
  skill_install_url: 5,
  mcp_list: 3,
  mcp_refresh: 8,
  mcp_call: 9,
};

class YieldSignal {
  constructor(public readonly reason: string) {}
}

class WaitingApprovalSignal {
  constructor(public readonly approvalId: string) {}
}

export type EngineMode = 'webhook' | 'cron';

export type EngineDeps = {
  env: Env;
  cfg: ResolvedConfig;
  budget: Budget;
  box: SecretBox;
  mode: EngineMode;
  /** Optional fixed clock for lease math in tests (defaults to Date.now()). */
  nowMs?: number;
  signal?: AbortSignal;
};

export type SliceResult = {
  runId: string;
  status: 'busy' | 'yielded' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled' | 'missing';
  detail?: string;
};

type ResolvedModel = {
  provider: ResolvedProvider;
  providerRow: ProviderRow;
  model: string;
  temperature: number | null;
  maxTokens: number | null;
  secrets: Array<string | null | undefined>;
};

type ResolvedModelError = {
  errorKey: string;
  errorParams?: Record<string, string>;
  errorText: string;
};

function toolBudgetEstimate(name: string): number {
  return TOOL_BUDGET_ESTIMATE[name] ?? 3;
}

function sanitizeToolCallId(raw: string, used: Set<string>): string {
  let id = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 64);
  if (!id || used.has(id)) id = `call_${randomToken(9).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 20)}`;
  while (used.has(id)) id = `call_${randomToken(10).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 22)}`;
  used.add(id);
  return id;
}

function isNotModified(error: unknown): boolean {
  return error instanceof TelegramError && /message is not modified/i.test(error.description);
}

function isHtmlParseError(error: unknown): boolean {
  if (!(error instanceof TelegramError)) return false;
  return /can't parse entities|can't find end of the entity|unsupported start tag|entity/i.test(error.description);
}

/**
 * Runs one slice of a resumable agent run.
 *
 * The run is a state machine stored in D1:
 *   queued/running -> (model call -> persist assistant tool_calls -> execute & persist each tool result)*
 *   -> persist final assistant message -> deliver (edit progress + send chunks + files) -> terminal status.
 *
 * Every slice is bounded by the invocation Budget and a soft deadline. When either is reached the
 * lease is released with status 'queued' and the cron sweeper resumes in a fresh invocation with
 * full subrequest budget. Suspended tool calls are derived from persisted messages: an assistant
 * message with tool_calls that lacks matching tool result rows is resumed before the next model call.
 */
export async function runSlice(deps: EngineDeps, runId: string): Promise<SliceResult> {
  const { env, cfg, budget, box, mode } = deps;
  if (deps.signal?.aborted) return { runId, status: 'busy' };
  const db = new Db(env.DB, budget);
  const startMs = deps.nowMs ?? Date.now();
  const token = randomToken(12);
  const redactionSecrets: Array<string | null | undefined> = [cfg.botToken, cfg.webhookSecret, cfg.masterKey];

  /* ------------------------------------------------------------- acquire */
  let acquired = false;
  try {
    acquired = await acquireRunLease(db, runId, token, startMs, LEASE_MS);
  } catch (error) {
    logError('engine.lease_failed', error, { run_id: runId }, redactionSecrets);
    return { runId, status: 'yielded', detail: 'lease query failed (will retry via cron)' };
  }
  if (!acquired) return { runId, status: 'busy' };

  let run: RunRow | null = null;
  try {
    run = await getRun(db, runId);
  } catch (error) {
    logError('engine.load_run_failed', error, { run_id: runId }, redactionSecrets);
    return { runId, status: 'yielded', detail: 'could not load run' };
  }
  if (!run) {
    try {
      await releaseRunLease(db, runId, token, { status: 'failed', error: 'Run row is missing.', finished_at: nowIso() });
    } catch {
      /* ignore */
    }
    return { runId, status: 'missing' };
  }
  const runRow: RunRow = run;
  const language: Language = runRow.language === 'fa' ? 'fa' : 'en';
  const state: RunState = runStateOf(runRow);
  if (!Array.isArray(state.events)) state.events = [];
  if (!Array.isArray(state.loadedSkills)) state.loadedSkills = [];
  if (!Array.isArray(state.outgoing)) state.outgoing = [];
  if (!state.loopCounts) state.loopCounts = {};

  const api = new TelegramApi({ botToken: cfg.botToken, apiBase: cfg.telegramApiBase }, budget);
  const chatId = runRow.chat_id;
  const ownerId = runRow.owner_id;
  const softDeadline =
    startMs + (mode === 'webhook' ? Math.min(cfg.sliceMs, 22_000) : cfg.sliceMs);

  let plan: PlanStep[] = parseJson<PlanStep[]>(runRow.plan, []);
  if (!Array.isArray(plan)) plan = [];
  let progressMessageId: number | null = runRow.progress_message_id ?? null;

  /* ----------------------------------------------------------- late state (declared for helpers) */
  let sess: SessionRow = null as unknown as SessionRow;
  let agentRow: AgentRow = null as unknown as AgentRow;
  let project: ProjectRow | null = null;
  let hist: MessageRow[] = [];
  let sliceImagesByMessage: Map<string, ProviderImage[]> | null = null;
  let sessionReady = false;

  /* ------------------------------------------------------------- release helpers */
  async function release(patch: RunPatch): Promise<void> {
    const full: RunPatch = { ...patch };
    full.state_json = JSON.stringify(state);
    if (full.plan === undefined) full.plan = plan.length ? JSON.stringify(plan) : null;
    await releaseRunLease(db, runRow.id, token, full);
  }

  async function yieldQueued(reason: string): Promise<SliceResult> {
    try {
      // Tell the owner why the run is pausing. Skipped for delivery waits (the final
      // placeholder is already on screen) and when there is not enough soft budget/time
      // left to send a message and still release the lease.
      const deliveryWait = reason.startsWith('delivery') || reason.startsWith('document delivery');
      if (!deliveryWait && budget.canAfford(2) && Date.now() + 500 < softDeadline) {
        await narrate(`<i>${escapeHtml(t(language, 'prog.paused'))}</i>`);
      }
    } catch {
      /* narration is best-effort */
    }
    try {
      await release({ status: 'queued', resume_at: Date.now() });
    } catch (error) {
      logError('engine.yield_release_failed', error, { run_id: runRow.id }, redactionSecrets);
    }
    return { runId: runRow.id, status: 'yielded', detail: reason };
  }

  function addEvent(event: Omit<RunEvent, 'at'>): void {
    state.events = state.events ?? [];
    state.events.push({ ...event, at: new Date().toISOString() });
    if (state.events.length > MAX_EVENTS) state.events = state.events.slice(-MAX_EVENTS);
  }

  /* ------------------------------------------------------------- skill state */
  let skillsRows: SkillRow[] = [];
  let skillsLoaded = false;
  async function ensureSkillsLoaded(): Promise<void> {
    if (skillsLoaded) return;
    skillsRows = await listSkills(db, ownerId);
    skillsLoaded = true;
  }

  const ctx: ToolContext = {
    env,
    cfg,
    db,
    budget,
    box,
    ownerId,
    run: runRow,
    session: sess,
    agent: agentRow,
    project: null,
    language,
    state,
    plan,
    githubToken: null,
    skillState: {
      sessionActive: [],
      runLoaded: [],
      autoMatched: [],
      active: [],
      restricting: [],
      unrestricted: true,
      effectiveTools: [],
    },
    outgoing: state.outgoing as OutgoingFile[],
    refreshSkills: async () => {
      const parsedTools = parseJson<unknown>(agentRow.tools, []);
      const tools: string[] = Array.isArray(parsedTools) ? parsedTools.filter((v): v is string => typeof v === 'string') : [];
      const next: SkillState = computeSkillState({
        agent: agentRow,
        agentToolNames: tools,
        sessionActiveSkills: parseSessionActiveSkills(sess),
        runLoadedSkills: state.loadedSkills ?? [],
        skills: skillsRows,
        autoMatched: state.autoMatched ?? [],
      });
      ctx.skillState = next;
    },
    applySkillToggle: async (name: string, active: boolean) => {
      await ensureSkillsLoaded();
      const q = name.trim().toLowerCase();
      const row = skillsRows.find((s) => s.id === q) ?? skillsRows.find((s) => s.name.toLowerCase() === q) ?? skillsRows.find((s) => s.id.includes(q) || s.name.toLowerCase().includes(q));
      if (!row) return { changed: false, note: 'Skill not found.' };
      if (!skillAllowedForAgent(agentRow, row.id)) return { changed: false, note: `Skill "${row.id}" is not permitted for this agent.` };
      if (active && row.enabled !== 1) return { changed: false, note: `Skill "${row.id}" is disabled.` };
      const sessionActive = parseSessionActiveSkills(sess);
      const loaded = state.loadedSkills ?? [];
      let changed = false;
      let nextSession = sessionActive;
      let nextLoaded = loaded;
      if (active) {
        if (!nextLoaded.includes(row.id)) {
          nextLoaded = [...nextLoaded, row.id];
          changed = true;
        }
        if (!nextSession.includes(row.id)) nextSession = [...nextSession, row.id];
      } else {
        if (!nextLoaded.includes(row.id)) {
          changed = true;
        } else {
          nextLoaded = nextLoaded.filter((id) => id !== row.id);
          changed = true;
        }
        nextSession = sessionActive.filter((id) => id !== row.id);
      }
      state.loadedSkills = nextLoaded;
      const sessionChanged = JSON.stringify(nextSession) !== JSON.stringify(sessionActive);
      if (sessionChanged) {
        sess.active_skills = JSON.stringify(nextSession);
        await db.run('UPDATE sessions SET active_skills = ?, updated_at = ? WHERE id = ?', sess.active_skills, nowIso(), sess.id);
      }
      await ctx.refreshSkills();
      return { changed: changed || sessionChanged, note: `Skill "${row.id}" ${active ? 'activated' : 'deactivated'}.` };
    },
    reloadSkills: async () => {
      skillsRows = await listSkills(db, ownerId);
      skillsLoaded = true;
      await ctx.refreshSkills();
    },
  };

  /* ------------------------------------------------------------- history helpers */
  function latestUserText(): string {
    for (let i = hist.length - 1; i >= 0; i--) {
      const row = hist[i]!;
      if (row.role === 'user') return row.content;
    }
    return '';
  }

  function getUnresolvedCalls(): { assistant: MessageRow | null; calls: ToolCallRecord[]; unresolved: Array<{ call: ToolCallRecord; callIndex: number }> } {
    let lastIdx = -1;
    for (let i = hist.length - 1; i >= 0; i--) {
      const row = hist[i]!;
      if (row.role === 'assistant' && parseToolCalls(row.tool_calls).length > 0) {
        lastIdx = i;
        break;
      }
    }
    if (lastIdx < 0) return { assistant: null, calls: [], unresolved: [] };
    const assistant = hist[lastIdx]!;
    const calls = parseToolCalls(assistant.tool_calls);
    const resolved = new Set<string>();
    for (let j = lastIdx + 1; j < hist.length; j++) {
      const row = hist[j]!;
      if (row.role === 'tool' && row.tool_call_id) resolved.add(row.tool_call_id);
    }
    const unresolved: Array<{ call: ToolCallRecord; callIndex: number }> = [];
    calls.forEach((call, callIndex) => {
      if (!resolved.has(call.id)) unresolved.push({ call, callIndex });
    });
    return { assistant, calls, unresolved };
  }

  async function persistToolResult(call: ToolCallRecord, content: string, isError: boolean): Promise<void> {
    const id = newId('msg', 12);
    const msg: NewMessage = {
      id,
      role: 'tool',
      content,
      toolCallId: call.id,
      toolName: call.name,
      isError,
      runId: runRow.id,
    };
    const newCount = await appendMessages(db, ownerId, sess, [msg]);
    sess.message_count = newCount;
    hist.push({
      id,
      session_id: sess.id,
      owner_id: ownerId,
      seq: newCount,
      role: 'tool',
      content,
      tool_calls: null,
      tool_call_id: call.id,
      tool_name: call.name,
      is_error: isError ? 1 : 0,
      run_id: runRow.id,
      created_at: nowIso(),
    });
  }

  async function persistAssistantMessage(opts: {
    id: string;
    content: string;
    toolCalls: ToolCallRecord[] | null;
    setFinal: boolean;
    terminalStatus?: 'completed' | 'failed' | 'cancelled';
    errorText?: string;
    errorReason?: string;
    incrementStep: boolean;
    extraStatements?: D1PreparedStatement[];
    extraMessagesBefore?: NewMessage[];
  }): Promise<void> {
    if (opts.setFinal) {
      state.finalMessageId = opts.id;
      state.finalText = opts.content;
      state.terminalStatus = opts.terminalStatus ?? 'completed';
      if (opts.errorText !== undefined) state.errorText = opts.errorText;
      if (opts.errorReason !== undefined) state.errorText = opts.errorReason;
    }
    const before = opts.extraMessagesBefore ?? [];
    const startSeq = sess.message_count + 1;
    const assistantMsg: NewMessage = {
      id: opts.id,
      role: 'assistant',
      content: opts.content,
      toolCalls: opts.toolCalls,
      runId: runRow.id,
    };
    const allMessages = [...before, assistantMsg];
    const statements: D1PreparedStatement[] = [
      ...messageInsertStatements(db, ownerId, sess.id, startSeq, allMessages),
      db.stmt('UPDATE sessions SET message_count = message_count + ?, updated_at = ? WHERE id = ?', allMessages.length, nowIso(), sess.id),
    ];
    if (opts.incrementStep) statements.push(db.stmt('UPDATE runs SET step_count = step_count + 1 WHERE id = ?', runRow.id));
    statements.push(runUpdateStatement(db, runRow.id, { state_json: JSON.stringify(state), plan: plan.length ? JSON.stringify(plan) : null }));
    if (opts.extraStatements) statements.push(...opts.extraStatements);
    await db.batch(statements);
    if (opts.incrementStep) runRow.step_count += 1;
    let seq = sess.message_count;
    for (const m of before) {
      seq += 1;
      hist.push({
        id: m.id ?? '',
        session_id: sess.id,
        owner_id: ownerId,
        seq,
        role: m.role,
        content: m.content,
        tool_calls: m.toolCalls && m.toolCalls.length ? JSON.stringify(m.toolCalls) : null,
        tool_call_id: m.toolCallId ?? null,
        tool_name: m.toolName ?? null,
        is_error: m.isError ? 1 : 0,
        run_id: runRow.id,
        created_at: nowIso(),
      });
    }
    seq += 1;
    sess.message_count = startSeq + allMessages.length - 1;
    hist.push({
      id: opts.id,
      session_id: sess.id,
      owner_id: ownerId,
      seq,
      role: 'assistant',
      content: opts.content,
      tool_calls: opts.toolCalls && opts.toolCalls.length ? JSON.stringify(opts.toolCalls) : null,
      tool_call_id: null,
      tool_name: null,
      is_error: 0,
      run_id: runRow.id,
      created_at: nowIso(),
    });
  }

  async function finishWithText(text: string, status: 'completed' | 'failed' | 'cancelled', errorText?: string, opts: { errorReason?: string } = {}): Promise<void> {
    await persistAssistantMessage({
      id: newId('msg', 12),
      content: text,
      toolCalls: null,
      setFinal: true,
      terminalStatus: status,
      errorText,
      errorReason: opts.errorReason,
      incrementStep: false,
    });
    await prepareFinalPlaceholder();
  }

  /* ------------------------------------------------------------- live narration */
  /**
   * Every meaningful action is sent as its own Telegram message (new messages notify;
   * edits do not) so the owner can follow the run step by step. Only the final
   * "writing the final answer" placeholder is later edited into the final answer, so
   * the complete step log stays in the chat.
   */
  let lastNarrationAt = 0;

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function safeDetail(text: string, max: number): string {
    const cleaned = redact(String(text ?? ''), redactionSecrets)
      .replace(/\r\n/g, '\n')
      .trim();
    if (cleaned.length <= max) return cleaned;
    return `${cleaned.slice(0, max)}\n… [${cleaned.length - max} more characters]`;
  }

  function formatArgs(args: Record<string, unknown>, max = NARRATION_ARGS_MAX): string {
    let text: string;
    try {
      text = JSON.stringify(args, null, 2);
    } catch {
      text = String(args);
    }
    if (!text || text === '{}') return '';
    return safeDetail(text, max);
  }

  /** Sends one narration message. Best-effort: never fails the run; returns the message id or null. */
  async function narrate(html: string): Promise<number | null> {
    if (!budget.canAfford(1)) return null;
    const gap = NARRATION_MIN_GAP_MS - (Date.now() - lastNarrationAt);
    if (gap > 0) await sleep(gap);
    try {
      const sent = await api.sendMessage(chatId, html);
      lastNarrationAt = Date.now();
      return sent.message_id;
    } catch (error) {
      if (error instanceof BudgetExceededError) return null;
      logError('engine.narrate_failed', error, { run_id: runRow.id }, redactionSecrets);
      return null;
    }
  }

  /**
   * Sends the "writing the final answer" placeholder and remembers its message id.
   * deliverFinal() edits this message into the final answer (or sends a new message when
   * no placeholder could be created). The id is persisted so a cron resume edits the same message.
   */
  async function prepareFinalPlaceholder(): Promise<void> {
    if (!budget.canAfford(2)) return;
    const step = Math.max(1, runRow.step_count);
    const id = await narrate(t(language, 'prog.final', { step }));
    if (id == null) return;
    progressMessageId = id;
    runRow.progress_message_id = id;
    if (budget.canAfford(1)) {
      try {
        await db.run('UPDATE runs SET progress_message_id = ?, updated_at = ? WHERE id = ?', id, nowIso(), runRow.id);
      } catch (error) {
        if (!(error instanceof BudgetExceededError)) logError('engine.progress_id_failed', error, { run_id: runRow.id }, redactionSecrets);
      }
    }
  }

  function toolStartHtml(name: string, args: Record<string, unknown>): string {
    // Plans are shown almost in full so the owner can follow the checklist.
    const argsText = formatArgs(args, name === 'update_plan' ? 1400 : NARRATION_ARGS_MAX);
    let html = t(language, 'prog.tool_start', { tool: escapeHtml(name) });
    if (argsText) html += `\n${t(language, 'prog.tool_input')}\n<pre>${escapeHtml(argsText)}</pre>`;
    return html;
  }

  async function narrateToolSkipped(name: string, reason: string): Promise<void> {
    await narrate(
      t(language, 'prog.tool_skipped', {
        tool: escapeHtml(name),
        reason: escapeHtml(clip(reason, 240)),
      }),
    );
  }

  async function narrateToolResult(name: string, ok: boolean, ms: number, summary: string | undefined, raw: string): Promise<void> {
    let html: string;
    if (ok) {
      const summaryText = summary ? ` — ${escapeHtml(clip(summary, 160))}` : '';
      html = t(language, 'prog.tool_done', { tool: escapeHtml(name), ms, summary: summaryText });
    } else {
      const reason = clip(raw.replace(/^Error:\s*/i, ''), 260);
      html = t(language, 'prog.tool_fail', { tool: escapeHtml(name), ms, reason: escapeHtml(reason) });
    }
    const preview = safeDetail(raw, name === 'update_plan' ? 1800 : NARRATION_RESULT_MAX);
    if (preview) html += `\n${t(language, 'prog.output')}\n<pre>${escapeHtml(preview)}</pre>`;
    await narrate(html);
  }

  /* ------------------------------------------------------------- delivery */
  async function deliverChunk(html: string, editId: number | null): Promise<'ok' | 'failed'> {
    const plain = stripTelegramHtml(html);
    if (editId != null) {
      try {
        await api.editMessageText(chatId, editId, html);
        return 'ok';
      } catch (error) {
        if (isNotModified(error)) return 'ok';
        if (isHtmlParseError(error)) {
          try {
            await api.editPlain(chatId, editId, plain);
            return 'ok';
          } catch (e2) {
            logError('delivery.edit_failed', e2, { run_id: runRow.id }, redactionSecrets);
            return 'failed';
          }
        }
        // Editing failed for another reason (e.g. message deleted): try sending a fresh message below.
      }
    }
    try {
      await api.sendMessage(chatId, html);
      return 'ok';
    } catch (error) {
      if (isHtmlParseError(error)) {
        try {
          await api.sendPlain(chatId, plain);
          return 'ok';
        } catch (e2) {
          logError('delivery.send_failed', e2, { run_id: runRow.id }, redactionSecrets);
          return 'failed';
        }
      }
      logError('delivery.send_failed', error, { run_id: runRow.id }, redactionSecrets);
      return 'failed';
    }
  }

  async function deliverFinal(): Promise<SliceResult> {
    const finalText = state.finalText ?? '';
    const finalStatus = state.terminalStatus ?? 'completed';
    const chunks = formatFinalChunks(finalText);
    let chunksSent = Math.min(state.chunksSent ?? 0, chunks.length);
    const outgoing = state.outgoing ?? [];
    let docsSent = Math.min(state.docsSent ?? 0, outgoing.length);

    // Text chunks (the first one replaces the progress message when available).
    while (chunksSent < chunks.length) {
      const remainingDocs = outgoing.length - docsSent;
      if (!budget.canAfford(1 + remainingDocs + 1)) {
        state.chunksSent = chunksSent;
        state.docsSent = docsSent;
        return yieldQueued('delivery budget');
      }
      const html = chunks[chunksSent]!;
      const editId = chunksSent === 0 && progressMessageId != null ? progressMessageId : null;
      const outcome = await deliverChunk(html, editId);
      if (outcome === 'failed') {
        state.deliveryFailures = (state.deliveryFailures ?? 0) + 1;
        state.chunksSent = chunksSent;
        state.docsSent = docsSent;
        if (state.deliveryFailures <= 2) {
          await release({ status: 'queued', resume_at: Date.now() + 3000 });
          return { runId: runRow.id, status: 'yielded', detail: 'telegram delivery failed; will retry' };
        }
        // Give up on this chunk after repeated failures, but finish the run.
        chunksSent += 1;
        state.chunksSent = chunksSent;
        continue;
      }
      chunksSent += 1;
      state.chunksSent = chunksSent;
    }

    // Queued files from file_send.
    while (docsSent < outgoing.length) {
      if (!budget.canAfford(1 + 1)) {
        state.docsSent = docsSent;
        return yieldQueued('document delivery budget');
      }
      const doc = outgoing[docsSent]!;
      const fileName = doc.path.split('/').pop() || 'file.txt';
      const caption = t(language, 'eng.docs_caption', { path: escapeHtml(doc.path) });
      try {
        await api.sendDocument(chatId, fileName, doc.content, `<b>${caption}</b>`);
      } catch (error) {
        logError('delivery.document_failed', error, { run_id: runRow.id }, redactionSecrets);
      }
      docsSent += 1;
      state.docsSent = docsSent;
    }

    state.chunksSent = chunksSent;
    state.docsSent = docsSent;
    await release({
      status: finalStatus,
      result_text: state.finalText ?? null,
      error: state.errorText ?? null,
      finished_at: nowIso(),
      resume_at: 0,
    });
    return { runId: runRow.id, status: finalStatus };
  }

  /* ------------------------------------------------------------- cancel */
  async function handleCancelAndDeliver(): Promise<SliceResult> {
    await expirePendingApprovals(db, runRow.id);
    const { unresolved } = getUnresolvedCalls();
    const text = t(language, 'eng.cancelled');
    const assistantId = newId('msg', 12);
    addEvent({ kind: 'note', label: 'Cancelled by owner' });
    const before: NewMessage[] = unresolved.map(({ call }) => ({
      role: 'tool',
      content: t(language, 'eng.cancel_note'),
      toolCallId: call.id,
      toolName: call.name,
      isError: true,
      runId: runRow.id,
    }));
    await persistAssistantMessage({
      id: assistantId,
      content: text,
      toolCalls: null,
      setFinal: true,
      terminalStatus: 'cancelled',
      incrementStep: false,
      extraMessagesBefore: before,
    });
    await prepareFinalPlaceholder();
    return deliverFinal();
  }

  /* ------------------------------------------------------------- approvals */
  let approvalsByCall: Map<string, ApprovalRow> | null = null;
  async function ensureApprovalsLoaded(): Promise<Map<string, ApprovalRow>> {
    if (approvalsByCall) return approvalsByCall;
    const rows = await listApprovalsForRun(db, runRow.id);
    approvalsByCall = new Map(rows.map((r) => [r.tool_call_id, r]));
    return approvalsByCall;
  }

  function approvalPromptHtml(call: ToolCallRecord, summary: string, preview: string | null): string {
    const lines: string[] = [];
    lines.push(`<b>${escapeHtml(t(language, 'eng.approval_title'))}</b>`);
    lines.push(escapeHtml(t(language, 'eng.approval_hint')));
    lines.push('');
    lines.push(`<b>${escapeHtml(t(language, 'eng.approval_tool'))}:</b> <code>${escapeHtml(call.name)}</code>`);
    lines.push(escapeHtml(clip(summary, 500)));
    if (preview && preview.trim()) {
      lines.push('');
      lines.push(`<b>${escapeHtml(t(language, 'eng.approval_preview'))}:</b>`);
      lines.push(`<pre>${escapeHtml(clip(preview, 1200))}</pre>`);
    }
    return lines.join('\n').slice(0, 4000);
  }

  /* ------------------------------------------------------------- tool execution */
  async function executeUnresolved(unresolved: Array<{ call: ToolCallRecord; callIndex: number }>): Promise<void> {
    for (const { call, callIndex } of unresolved) {
      // Refresh skill state before every call (skill_load can change the allowed tools mid-step).
      await ctx.refreshSkills();
      if (callIndex >= MAX_CALLS_PER_STEP) {
        const content = `Error: too many tool calls in one step (max ${MAX_CALLS_PER_STEP}). This call was not executed; split the work into smaller steps.`;
        await persistToolResult(call, content, true);
        addEvent({ kind: 'tool', label: call.name, ok: false, preview: 'skipped: tool call limit per step' });
        await narrateToolSkipped(call.name, `too many tool calls in one step (max ${MAX_CALLS_PER_STEP})`);
        continue;
      }
      const allowed = ctx.skillState.effectiveTools;
      const prepared = prepareToolCall(call, allowed);
      if (prepared.error || !prepared.def || !prepared.args) {
        const content = `Error: ${prepared.error ?? 'Invalid tool call.'}`;
        await persistToolResult(call, content, true);
        addEvent({ kind: 'tool', label: call.name, ok: false, preview: clip(content.replace(/^Error:\s*/, ''), 90) });
        await narrateToolSkipped(call.name, content);
        continue;
      }
      const def = prepared.def;
      const args = prepared.args;

      // Precondition checks (e.g. missing GitHub token) fail before asking for approval.
      if (def.precheck) {
        const pre = def.precheck(args, ctx);
        if (pre) {
          await persistToolResult(call, `Error: ${pre}`, true);
          addEvent({ kind: 'tool', label: call.name, ok: false, preview: clip(pre, 90) });
          await narrateToolSkipped(call.name, pre);
          continue;
        }
      }

      // Loop protection: identical tool calls beyond 3 times are refused.
      const sig = prepared.signature;
      const prior = state.loopCounts?.[sig] ?? 0;
      if (prior >= 3) {
        await persistToolResult(
          call,
          'Error: loop protection stopped this call — the exact same tool call already ran 3 times. Try a different approach or finish with what you know.',
          true,
        );
        addEvent({ kind: 'tool', label: call.name, ok: false, preview: 'loop protection' });
        await narrateToolSkipped(call.name, 'the exact same call already ran 3 times (loop protection)');
        continue;
      }

      if (def.needsApproval) {
        const approvals = await ensureApprovalsLoaded();
        const existing = approvals.get(call.id);
        if (!existing) {
          // Room for approvalPreview (≤1 query) + createApproval (1) + approval prompt (1) + release (1).
          if (!budget.canAfford(5)) throw new YieldSignal('approval budget');
          if (!budget.canAfford(1 + 1 + 1)) throw new YieldSignal('approval budget');
          const approvalId = newId('apr', 8);
          const summary = def.approvalSummary ? def.approvalSummary(args) : `Run ${call.name}`;
          let preview: string | null = null;
          try {
            preview = def.approvalPreview ? await def.approvalPreview(args, ctx) : null;
          } catch {
            preview = null;
          }
          const createdAt = nowIso();
          const row: ApprovalRow = {
            id: approvalId,
            run_id: runRow.id,
            tool_call_id: call.id,
            tool_name: call.name,
            args_json: JSON.stringify(args),
            summary,
            preview,
            status: 'pending',
            created_at: createdAt,
            decided_at: null,
          };
          await createApproval(db, {
            id: approvalId,
            run_id: runRow.id,
            tool_call_id: call.id,
            tool_name: call.name,
            args_json: row.args_json,
            summary,
            preview,
          });
          approvals.set(call.id, row);
          const html = approvalPromptHtml(call, summary, preview);
          try {
            await api.sendMessage(chatId, html, {
              replyMarkup: {
                inline_keyboard: [
                  [
                    { text: t(language, 'eng.approve'), callback_data: `apr:${approvalId}` },
                    { text: t(language, 'eng.deny'), callback_data: `deny:${approvalId}` },
                  ],
                ],
              },
            });
          } catch (error) {
            // Remove the approval so the prompt can be requested again when the run resumes.
            logError('engine.approval_prompt_failed', error, { run_id: runRow.id }, redactionSecrets);
            approvals.delete(call.id);
            try {
              await db.run('DELETE FROM approvals WHERE id = ?', approvalId);
            } catch {
              /* ignore */
            }
            throw new YieldSignal('approval prompt could not be delivered');
          }
          addEvent({ kind: 'note', label: `Waiting for approval: ${call.name}`, preview: clip(summary, 80) });
          await release({ status: 'waiting_approval', resume_at: 0 });
          throw new WaitingApprovalSignal(approvalId);
        }
        if (existing.status === 'pending') {
          // An orphaned pending approval (should be rare): wait again without creating a new prompt.
          await release({ status: 'waiting_approval', resume_at: 0 });
          throw new WaitingApprovalSignal(existing.id);
        }
        if (existing.status === 'denied') {
          await persistToolResult(call, `Error: ${t(language, 'eng.denied_result')}`, true);
          addEvent({ kind: 'tool', label: call.name, ok: false, preview: 'denied by owner' });
          await narrateToolSkipped(call.name, 'you denied this action');
          continue;
        }
        if (existing.status === 'expired') {
          await persistToolResult(call, 'Error: the approval request expired before it was decided. The action was not executed.', true);
          addEvent({ kind: 'tool', label: call.name, ok: false, preview: 'approval expired' });
          await narrateToolSkipped(call.name, 'the approval request expired before it was decided');
          continue;
        }
        // status === 'approved' → execute below.
      }

      const estimate = toolBudgetEstimate(call.name);
      if (!budget.canAfford(estimate)) throw new YieldSignal(`tool budget (${call.name})`);

      // Announce the tool with its exact arguments before running it.
      await narrate(toolStartHtml(call.name, args));

      let result: ToolExecutionResult;
      const startedAt = Date.now();
      try {
        result = await runToolSafely(def, args, ctx);
      } catch (error) {
        if (error instanceof BudgetExceededError) throw new YieldSignal(`tool interrupted by budget (${call.name})`);
        throw error;
      }
      state.loopCounts = state.loopCounts ?? {};
      state.loopCounts[sig] = prior + 1;
      const ok = result.ok;
      const raw = result.content || (ok ? '(done)' : 'Error: the tool failed without details.');
      const content =
        raw.length > MAX_TOOL_RESULT_CHARS ? `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}\n… [truncated ${raw.length - MAX_TOOL_RESULT_CHARS} characters]` : raw;
      await persistToolResult(call, content, !ok);
      const elapsed = Date.now() - startedAt;
      addEvent({
        kind: 'tool',
        label: `${call.name}${result.summary ? ` · ${clip(result.summary, 70)}` : ''}`,
        ok,
        ms: elapsed,
        preview: ok ? undefined : clip(raw.replace(/^Error:\s*/, ''), 90),
      });
      await narrateToolResult(call.name, ok, elapsed, result.summary, raw);
    }
  }

  /* ------------------------------------------------------------- provider resolution */
  let resolvedModel: ResolvedModel | null = null;

  async function resolveModel(): Promise<ResolvedModel | ResolvedModelError> {
    if (resolvedModel) return resolvedModel;
    const providers = await listProviders(db, ownerId);
    const defaultProvider = providers.find((p) => p.enabled === 1) ?? null;
    const wantedId = sess.provider_id ?? agentRow.provider_id ?? defaultProvider?.id ?? null;
    if (!wantedId) {
      return { errorKey: 'eng.no_provider', errorText: 'No AI provider is configured.' };
    }
    const providerRow = providers.find((p) => p.id === wantedId) ?? null;
    if (!providerRow || providerRow.enabled !== 1) {
      return { errorKey: 'eng.provider_missing', errorText: 'The selected AI provider is missing or disabled.' };
    }
    const model = (sess.model_id ?? agentRow.model_id ?? providerRow.default_model ?? '').trim();
    if (!model) {
      return { errorKey: 'eng.no_model', errorText: 'No model is selected.' };
    }
    let apiKey: string | null = null;
    if (providerRow.api_key_enc) {
      apiKey = await box.open(providerRow.api_key_enc);
      if (apiKey === null) {
        return {
          errorKey: 'eng.key_decrypt',
          errorParams: { name: providerRow.name },
          errorText: `Credentials of provider "${providerRow.name}" could not be decrypted.`,
        };
      }
    }
    let headers: Record<string, string> = {};
    if (providerRow.headers_enc) {
      const rawHeaders = await box.open(providerRow.headers_enc);
      if (rawHeaders) {
        const parsed = parseJson<unknown>(rawHeaders, {});
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'string') headers[k] = v;
          }
        }
      }
    }
    const resolved: ResolvedProvider = {
      id: providerRow.id,
      name: providerRow.name,
      protocol: providerRow.protocol,
      baseUrl: providerRow.base_url,
      apiKey,
      headers,
      defaultModel: providerRow.default_model,
      temperature: providerRow.temperature,
      maxTokens: providerRow.max_tokens,
    };
    if (apiKey) redactionSecrets.push(apiKey);
    resolvedModel = {
      provider: resolved,
      providerRow,
      model,
      temperature: agentRow.temperature ?? providerRow.temperature ?? null,
      maxTokens: agentRow.max_tokens ?? providerRow.max_tokens ?? null,
      secrets: [apiKey],
    };
    return resolvedModel;
  }

  /* ------------------------------------------------------------- system prompt (lazy, cached per slice) */
  let cachedSystemPrompt: string | null = null;
  async function ensureSystemPrompt(): Promise<string> {
    if (cachedSystemPrompt !== null) return cachedSystemPrompt;
    const query = latestUserText();
    const memories = await retrieveMemoriesForContext(db, ownerId, {
      projectId: project?.id ?? null,
      sessionId: sess.id,
      query,
      limit: 8,
    });
    const contextMemories: ContextMemory[] = memories.map((m) => ({ kind: m.kind, content: m.content, tags: m.tags, scope: m.scope }));
    let projectFiles: string[] | null = null;
    if (project) {
      const files = await listFileRows(db, project.id);
      projectFiles = files.map((f) => f.path);
    }
    const skillState = ctx.skillState;
    const activeIds = new Set(skillState.active);
    const autoIds = new Set((state.autoMatched ?? []).filter((id) => !activeIds.has(id)));
    const activeRows = skillsRows.filter((s) => activeIds.has(s.id));
    const autoRows = skillsRows.filter((s) => autoIds.has(s.id) && s.enabled === 1);
    cachedSystemPrompt = buildSystemPrompt({
      run: runRow,
      session: sess,
      agent: agentRow,
      language,
      project,
      projectFiles,
      skillState,
      skills: activeRows,
      autoSkills: autoRows,
      memories: contextMemories,
      allowedTools: skillState.effectiveTools,
      maxHistory: cfg.maxHistory,
      nowIso: nowIso(),
    });
    return cachedSystemPrompt;
  }

  /* ============================================================== main body */
  try {
    // 1. Load run dependencies.
    const sessionRow = await getSession(db, ownerId, runRow.session_id);
    if (!sessionRow) {
      const text = t(language, 'eng.failed', { reason: 'the chat session no longer exists.' });
      await release({ status: 'failed', error: 'Session missing', result_text: text, finished_at: nowIso() });
      return { runId: runRow.id, status: 'failed', detail: 'session missing' };
    }
    sess = sessionRow;
    sessionReady = true;
    ctx.session = sess;

    const loadedAgent = (await getAgent(db, ownerId, runRow.agent_id)) ?? (await getAgent(db, ownerId, 'general'));
    if (!loadedAgent) {
      const text = t(language, 'eng.failed', { reason: 'the agent profile could not be loaded.' });
      const assistantId = newId('msg', 12);
      state.finalMessageId = assistantId;
      state.finalText = text;
      state.terminalStatus = 'failed';
      state.errorText = 'Agent profile missing';
      await db.batch([
        ...messageInsertStatements(db, ownerId, sess.id, sess.message_count + 1, [{ id: assistantId, role: 'assistant', content: text, runId: runRow.id }]),
        db.stmt('UPDATE sessions SET message_count = message_count + 1, updated_at = ? WHERE id = ?', nowIso(), sess.id),
        runUpdateStatement(db, runRow.id, { state_json: JSON.stringify(state), plan: plan.length ? JSON.stringify(plan) : null }),
      ]);
      sess.message_count += 1;
      return await deliverFinal();
    }
    agentRow = loadedAgent;
    ctx.agent = agentRow;
    project = sess.project_id ? await getProject(db, ownerId, sess.project_id) : null;
    ctx.project = project;
    hist = await getRecentMessages(db, sess.id, Math.max(cfg.maxHistory + 24, 64));
    const ghSecret = await getSecret(db, ownerId, 'github_token');
    ctx.githubToken = ghSecret ? await box.open(ghSecret) : null;

    // 2. Cancellation requested before anything else.
    if (runRow.cancel_requested === 1) {
      return await handleCancelAndDeliver();
    }

    // 3. Already produced a final answer in an earlier slice → only delivery remains.
    if (state.finalMessageId) {
      return await deliverFinal();
    }

    // 4. Skills (initial load).
    await ensureSkillsLoaded();
    if (state.autoMatched === undefined) {
      state.autoMatched = matchAutoSkills(skillsRows, agentRow, latestUserText());
    }
    await ctx.refreshSkills();
    ctx.outgoing = state.outgoing as OutgoingFile[];

    // 5. Live narration: introduce the run once, then send a short note on every resumed slice.
    try {
      if (!state.narratedStart) {
        state.narratedStart = true;
        const startLines: string[] = [
          t(language, 'prog.start', { agent: escapeHtml(agentRow.name), steps: runRow.max_steps }),
        ];
        if (project) startLines.push(t(language, 'prog.start_project', { project: escapeHtml(clip(project.name, 60)) }));
        const activeNames = ctx.skillState.active.map((id) => skillsRows.find((s) => s.id === id)?.name ?? id);
        if (activeNames.length) {
          startLines.push(t(language, 'prog.start_skills', { skills: escapeHtml(activeNames.join(', ')) }));
        }
        await narrate(startLines.join('\n'));
      } else if (runRow.step_count > 0 || mode === 'cron') {
        await narrate(
          t(language, 'prog.resumed', {
            step: Math.min(runRow.max_steps, runRow.step_count + 1),
            max: runRow.max_steps,
          }),
        );
      }
    } catch {
      /* narration is best-effort */
    }

    // 6. Agent loop.
    while (true) {
      if (deps.signal?.aborted) throw new YieldSignal('invocation aborted');
      if (budget.remainingSoft() < 6) throw new YieldSignal('low subrequest budget');
      const remainingBefore = softDeadline - Date.now();
      if (remainingBefore < 1200) throw new YieldSignal('slice time budget');

      // Fresh cancellation check (another invocation may have set the flag).
      const cancelRow = await db.first<{ cancel_requested: number }>('SELECT cancel_requested FROM runs WHERE id = ?', runRow.id);
      if (cancelRow?.cancel_requested === 1) {
        return await handleCancelAndDeliver();
      }

      await ctx.refreshSkills();
      ctx.outgoing = state.outgoing as OutgoingFile[];

      const { calls, unresolved } = getUnresolvedCalls();
      if (unresolved.length) {
        await executeUnresolved(unresolved);
        continue;
      }
      void calls;

      // ---- Model call ----
      if (runRow.step_count >= runRow.max_steps) {
        const text = t(language, 'eng.max_steps', { steps: runRow.max_steps });
        addEvent({ kind: 'note', label: 'Step limit reached' });
        await finishWithText(text, 'completed');
        return await deliverFinal();
      }

      if (!budget.canAfford(4)) throw new YieldSignal('model call budget');
      const remaining = softDeadline - Date.now();
      if (remaining < 1200) throw new YieldSignal('slice time budget');

      const rm = await resolveModel();
      if ('errorKey' in rm) {
        const text = t(language, rm.errorKey, rm.errorParams ?? {});
        await finishWithText(text, 'failed', rm.errorText);
        return await deliverFinal();
      }

      const systemPrompt = await ensureSystemPrompt();
      const contextRows = hist.slice(-cfg.maxHistory);
      let imagesByMessage: Map<string, ProviderImage[]> | undefined = sliceImagesByMessage ?? undefined;
      if (!imagesByMessage) {
        const userIds = contextRows.filter((r) => r.role === 'user').map((r) => r.id);
        imagesByMessage = await getImageAttachmentsForMessages(db, ownerId, userIds);
        sliceImagesByMessage = imagesByMessage;
      }
      const providerMessages: ProviderMessage[] = [
        { role: 'system', content: systemPrompt },
        ...buildProviderMessages(contextRows, sess, imagesByMessage),
      ];
      const toolSpecs = providerToolSpecs(ctx.skillState.effectiveTools);
      const timeoutMs =
        mode === 'cron' ? 55_000 : Math.max(3000, Math.min(55_000, remaining - 1000));
      const remainingAfterReserve = budget.remainingSoft();
      const maxRetries = remainingAfterReserve >= 7 && remaining > 15_000 ? 1 : 0;

      const stepNo = runRow.step_count + 1;
      addEvent({ kind: 'model', label: `Step ${stepNo}: thinking…` });
      await narrate(
        t(language, 'prog.step', {
          step: stepNo,
          max: runRow.max_steps,
          provider: escapeHtml(rm.provider.name),
          model: escapeHtml(rm.model),
          messages: providerMessages.length,
          tools: toolSpecs.length,
        }),
      );

      let chat: ChatResult;
      try {
        chat = await callProviderFn(
          rm.provider,
          {
            model: rm.model,
            messages: providerMessages,
            tools: toolSpecs,
            temperature: rm.temperature,
            maxTokens: rm.maxTokens,
          },
          {
            timeoutMs,
            maxRetries,
            budget,
            secrets: rm.secrets,
            signal: deps.signal,
          },
        );
      } catch (error) {
        if (error instanceof BudgetExceededError) throw new YieldSignal('provider budget');
        if (error instanceof ProviderError) {
          const reason = clip(error.message, 350);
          if (error.retryable) {
            state.retryCount = (state.retryCount ?? 0) + 1;
            addEvent({ kind: 'error', label: 'Provider temporarily unavailable', preview: clip(reason, 90) });
            if (state.retryCount <= MAX_PROVIDER_RETRIES) {
              if (budget.canAfford(2)) {
                await narrate(
                  t(language, 'prog.retry', {
                    provider: escapeHtml(rm.provider.name),
                    reason: escapeHtml(clip(reason, 200)),
                  }),
                );
              }
              await release({ status: 'queued', resume_at: Date.now() + 2000 * state.retryCount });
              return { runId: runRow.id, status: 'yielded', detail: 'provider retry scheduled' };
            }
            await finishWithText(t(language, 'eng.retry_exhausted', { reason }), 'failed', reason);
            return await deliverFinal();
          }
          await finishWithText(t(language, 'eng.failed', { reason }), 'failed', reason);
          return await deliverFinal();
        }
        throw error;
      }

      state.retryCount = 0;

      // Normalize tool calls (unique, provider-safe ids and names).
      const usedIds = new Set<string>();
      const normalizedCalls: ToolCallRecord[] = [];
      for (const rawCall of chat.toolCalls ?? []) {
        const name = String(rawCall?.name ?? '').trim().slice(0, 80);
        if (!name) continue;
        const id = sanitizeToolCallId(String(rawCall?.id ?? ''), usedIds);
        const args = typeof rawCall.arguments === 'string' ? rawCall.arguments : JSON.stringify(rawCall.arguments ?? {});
        normalizedCalls.push({ id, name, arguments: args || '{}' });
      }

      // Remove the "thinking" event added just before the call.
      if (state.events?.length && state.events[state.events.length - 1]?.kind === 'model') state.events.pop();

      if (!normalizedCalls.length) {
        // Final answer.
        let text = (chat.text ?? '').trim();
        if (!text) text = t(language, 'eng.empty_reply');
        if (chat.finishReason === 'length') text += t(language, 'eng.length_note');
        addEvent({ kind: 'model', label: `Step ${runRow.step_count + 1}: final answer`, ok: true });
        await persistAssistantMessage({
          id: newId('msg', 12),
          content: text,
          toolCalls: null,
          setFinal: true,
          terminalStatus: 'completed',
          incrementStep: true,
        });
        await prepareFinalPlaceholder();
        return await deliverFinal();
      }

      // Assistant message with tool calls: persist it together with step_count and state.
      const step = runRow.step_count + 1;
      const assistantText = (chat.text ?? '').trim();
      addEvent({
        kind: 'model',
        label: `Step ${step}: ${clip(assistantText || normalizedCalls.map((c) => c.name).join(', '), 80)}`,
      });
      await persistAssistantMessage({
        id: newId('msg', 12),
        content: assistantText,
        toolCalls: normalizedCalls,
        setFinal: false,
        incrementStep: true,
      });
      const nextLines: string[] = [];
      if (assistantText) {
        nextLines.push(t(language, 'prog.says', { text: escapeHtml(clip(assistantText, NARRATION_TEXT_MAX)) }));
      }
      nextLines.push(t(language, 'prog.next_tools', { tools: escapeHtml(normalizedCalls.map((c) => c.name).join(', ')) }));
      await narrate(nextLines.join('\n'));
    }
  } catch (error) {
    if (error instanceof YieldSignal) return yieldQueued(error.reason);
    if (error instanceof WaitingApprovalSignal) {
      return { runId: runRow.id, status: 'waiting_approval', detail: error.approvalId };
    }
    if (error instanceof BudgetExceededError) return yieldQueued(`budget exceeded (${error.kind})`);

    // Unexpected exception: retry once, then fail the run with a clear message.
    logError('engine.crash', error, { run_id: runRow.id, mode }, redactionSecrets);
    state.crashCount = (state.crashCount ?? 0) + 1;
    try {
      if (sessionReady && state.crashCount >= 2) {
        if (state.finalMessageId) {
          return await deliverFinal();
        }
        const reason = safeErrorText(error, redactionSecrets, 300);
        await finishWithText(t(language, 'eng.failed', { reason }), 'failed', reason);
        return await deliverFinal();
      }
      await release({ status: 'queued', resume_at: 0 });
      return { runId: runRow.id, status: 'yielded', detail: 'internal error; retrying via cron' };
    } catch (recoveryError) {
      logError('engine.crash_recovery_failed', recoveryError, { run_id: runRow.id }, redactionSecrets);
      try {
        await releaseRunLease(db, runRow.id, token, {
          status: 'failed',
          error: 'Internal engine error during recovery.',
          finished_at: nowIso(),
        });
      } catch {
        /* lease will expire on its own */
      }
      return { runId: runRow.id, status: 'failed', detail: 'crash' };
    }
  }
}
