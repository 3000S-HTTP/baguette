import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/core/budget.js';
import { runSlice } from '../src/agent/engine.js';
import {
  decideApproval,
  getApproval,
  getMessagesAfter,
  getRecentMessages,
  getRun,
  getSession,
  listApprovalsForRun,
  runStateOf,
  updateRun,
  updateSession,
} from '../src/db/repo.js';
import { createProject, getFileRow, putFile } from '../src/workspace/service.js';
import { runSweep } from '../src/agent/sweeper.js';
import type { Env } from '../src/env.js';
import type { RunState } from '../src/db/types.js';
import {
  addTestProvider,
  createHarness,
  FakeTelegram,
  insertProviderRow,
  installFetch,
  jsonResponse,
  openAiText,
  openAiToolCalls,
  startTestRun,
  TEST_PROVIDER_BASE,
  type FetchCall,
  type Harness,
} from './helpers/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type ProviderHandler = (call: FetchCall) => Response | Promise<Response>;

type EngineSetup = {
  h: Harness;
  tg: FakeTelegram;
  providerCalls: FetchCall[];
  script: ProviderHandler[];
  providerId: string | null;
};

async function setup(opts: { env?: Partial<Env>; script?: ProviderHandler[]; provider?: boolean } = {}): Promise<EngineSetup> {
  const h = await createHarness({ BAGUETTE_SLICE_MS: '12000', ...(opts.env ?? {}) });
  const tg = new FakeTelegram();
  const providerCalls: FetchCall[] = [];
  const script: ProviderHandler[] = [...(opts.script ?? [])];
  const providerId = opts.provider === false ? null : await addTestProvider(h);
  installFetch([
    tg.route,
    (call) => {
      if (call.url.startsWith(TEST_PROVIDER_BASE)) {
        providerCalls.push(call);
        const next = script.shift();
        if (!next) throw new Error('No scripted provider response left');
        return next(call);
      }
      return undefined;
    },
  ]);
  return { h, tg, providerCalls, script, providerId };
}

async function slice(s: EngineSetup, runId: string, budget = 42, mode: 'webhook' | 'cron' = 'webhook') {
  return runSlice({ env: s.h.env, cfg: s.h.cfg, budget: new Budget(budget), box: s.h.box, mode }, runId);
}

describe('agent engine: basic runs', () => {
  it('answers a simple message, persists messages and replaces the progress message with formatted output', async () => {
    const s = await setup({ script: [() => openAiText('Hello **owner**!')] });
    const fx = await startTestRun(s.h, 'Say hello', { providerId: s.providerId });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');

    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('completed');
    expect(run.result_text).toBe('Hello **owner**!');
    expect(run.error).toBeNull();
    expect(run.step_count).toBe(1);
    expect(run.finished_at).toBeTruthy();
    const state = runStateOf(run);
    expect(state.terminalStatus).toBe('completed');
    expect(state.chunksSent).toBe(1);
    expect(state.finalText).toBe('Hello **owner**!');

    // Provider request shape.
    expect(s.providerCalls).toHaveLength(1);
    const call = s.providerCalls[0]!;
    expect(call.url).toBe(`${TEST_PROVIDER_BASE}/chat/completions`);
    expect(call.headers.authorization).toMatch(/^Bearer sk-test/);
    const body = call.json();
    expect(body.model).toBe('test-model');
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('General Agent of BAGUETTE');
    expect(body.messages[1]).toEqual({ role: 'user', content: 'Say hello' });
    expect(body.messages.map((m: any) => m.role)).not.toContain('tool');
    const toolNames = body.tools.map((t: any) => t.function.name);
    expect(toolNames).toEqual(expect.arrayContaining(['calc', 'file_read', 'web_search', 'skill_load']));

    // Messages persisted.
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1]!.content).toBe('Hello **owner**!');
    expect(msgs[1]!.run_id).toBe(fx.run.id);
    expect((await getSession(s.h.db, s.h.ownerId, fx.session.id))!.message_count).toBe(2);

    // Telegram: live step-by-step narration (run start, model step, final placeholder),
    // then the placeholder is edited with the formatted final answer.
    const sends = s.tg.methods('sendMessage');
    expect(sends).toHaveLength(3);
    expect(sends[0]!.params.text).toContain('Task accepted');
    expect(sends[0]!.params.text).toContain('General Agent');
    expect(sends[1]!.params.text).toContain('Step 1/8');
    expect(sends[1]!.params.text).toContain('test-model');
    expect(sends[2]!.params.text).toContain('writing the final answer');
    const edits = s.tg.methods('editMessageText');
    expect(edits.length).toBeGreaterThanOrEqual(1);
    const finalEdit = edits[edits.length - 1]!;
    expect(finalEdit.params.message_id).toBe(1002);
    expect(finalEdit.params.text).toContain('Hello <b>owner</b>!');
  });

  it('runs a multi-step tool loop and feeds the tool result back to the model', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'call_42', name: 'calc', arguments: { expression: '6 * 7' } }]),
        () => openAiText('The answer is **42**.'),
      ],
    });
    const fx = await startTestRun(s.h, 'What is 6 * 7?', { providerId: s.providerId });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    expect(s.providerCalls).toHaveLength(2);

    // Second provider request includes the assistant tool_call and the tool result.
    const second = s.providerCalls[1]!.json();
    const assistant = second.messages.find((m: any) => m.role === 'assistant');
    expect(assistant.tool_calls[0]).toMatchObject({ id: 'call_42', type: 'function', function: { name: 'calc' } });
    const toolMsg = second.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg).toEqual({ role: 'tool', tool_call_id: 'call_42', content: '6 * 7 = 42' });

    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(msgs[1]!.tool_calls).toContain('calc');
    expect(msgs[2]!.content).toBe('6 * 7 = 42');
    expect(msgs[2]!.is_error).toBe(0);
    expect(msgs[3]!.content).toBe('The answer is **42**.');

    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('completed');
    expect(run.step_count).toBe(2);
    const state = runStateOf(run);
    expect(state.loopCounts && Object.values(state.loopCounts)[0]).toBe(1);

    // Complete step-by-step narration, in order, followed by the answer editing the last placeholder.
    const narrations = s.tg.methods('sendMessage').map((c) => String(c.params.text));
    expect(narrations).toHaveLength(7);
    expect(narrations[0]).toContain('Task accepted');
    expect(narrations[0]).toContain('up to 8 steps');
    expect(narrations[1]).toContain('Step 1/8');
    expect(narrations[1]).toContain('TestAI');
    expect(narrations[1]).toContain('test-model');
    expect(narrations[2]).toContain('Next actions: calling calc');
    expect(narrations[3]).toContain('Running <b>calc</b>');
    expect(narrations[3]).toContain('"expression": "6 * 7"');
    expect(narrations[4]).toContain('finished in');
    expect(narrations[4]).toContain('6 * 7 = 42');
    expect(narrations[5]).toContain('Step 2/8');
    expect(narrations[6]).toContain('writing the final answer');
    const finalEdit = s.tg.methods('editMessageText').at(-1)!;
    expect(finalEdit.params.message_id).toBe(1006);
    expect(finalEdit.params.text).toContain('The answer is <b>42</b>.');
  });

  it('turns malformed/unknown/disallowed tool calls into error results and lets the model recover', async () => {
    const s = await setup({
      script: [
        () =>
          openAiToolCalls([
            { id: 'c1', name: 'does_not_exist', arguments: {} },
            { id: 'c2', name: 'calc', arguments: '{not json' },
            { id: 'c3', name: 'calc', arguments: {} },
          ]),
        () => openAiText('Recovered.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Try tools', { providerId: s.providerId });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    const toolMsgs = msgs.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(3);
    expect(toolMsgs.every((m) => m.is_error === 1)).toBe(true);
    expect(toolMsgs[0]!.content).toMatch(/Unknown tool "does_not_exist"/);
    expect(toolMsgs[1]!.content).toMatch(/Invalid JSON/);
    expect(toolMsgs[2]!.content).toMatch(/Invalid arguments for calc/);

    const second = s.providerCalls[1]!.json();
    const toolContents = second.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    expect(toolContents).toHaveLength(3);
    expect(toolContents[0]).toContain('Unknown tool');
    expect(msgs[msgs.length - 1]!.content).toBe('Recovered.');
    // Each blocked call is narrated with its reason instead of a tool start message.
    const skippedNotes = s.tg.methods('sendMessage').map((c) => String(c.params.text)).filter((txt) => txt.includes('was not run'));
    expect(skippedNotes).toHaveLength(3);
    expect(skippedNotes[0]).toContain('does_not_exist');
    expect(skippedNotes[1]).toContain('Invalid JSON');
  });

  it('enforces active skill tool restrictions (skill tools become disallowed)', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'c1', name: 'calc', arguments: { expression: '1+1' } }]),
        () => openAiText('Cannot calculate here.'),
      ],
    });
    const fx = await startTestRun(s.h, 'calc please', { providerId: s.providerId });
    // The built-in web-research skill does not allow calc.
    await updateSession(s.h.db, s.h.ownerId, fx.session.id, { active_skills: JSON.stringify(['web-research']) });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    const toolMsg = (await getRecentMessages(s.h.db, fx.session.id, 20)).find((m) => m.role === 'tool')!;
    expect(toolMsg.is_error).toBe(1);
    expect(toolMsg.content).toMatch(/is not available in this context/);
    const offeredTools = s.providerCalls[0]!.json().tools.map((t: any) => t.function.name);
    expect(offeredTools).not.toContain('calc');
    expect(offeredTools).toContain('web_search');
  });
});

describe('agent engine: limits, loop protection and retries', () => {
  it('stops at max_steps and returns a partial-work message', async () => {
    let n = 0;
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'a1', name: 'calc', arguments: { expression: '1+1' } }]),
        () => openAiToolCalls([{ id: 'a2', name: 'calc', arguments: { expression: '1+2' } }]),
        () => openAiToolCalls([{ id: 'a3', name: 'calc', arguments: { expression: '1+3' } }]),
      ],
    });
    const fx = await startTestRun(s.h, 'Keep going', { providerId: s.providerId, maxSteps: 2 });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    expect(s.providerCalls).toHaveLength(2);
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.step_count).toBe(2);
    expect(run.status).toBe('completed');
    expect(run.result_text).toContain('step limit (2 steps)');
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.filter((m) => m.role === 'tool')).toHaveLength(2);
    expect(msgs.at(-1)!.content).toContain('step limit');
    void n;
  });

  it('loop protection refuses the 4th identical tool call', async () => {
    let counter = 0;
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'l1', name: 'calc', arguments: { expression: '2+2' } }]),
        () => openAiToolCalls([{ id: 'l2', name: 'calc', arguments: { expression: '2+2' } }]),
        () => openAiToolCalls([{ id: 'l3', name: 'calc', arguments: { expression: '2+2' } }]),
        () => openAiToolCalls([{ id: 'l4', name: 'calc', arguments: { expression: '2+2' } }]),
      ],
    });
    const fx = await startTestRun(s.h, 'Loop', { providerId: s.providerId, maxSteps: 4 });
    // Detailed live narration uses extra subrequests, so a long run may yield and continue
    // in fresh invocations exactly like the cron sweeper does.
    let res = await slice(s, fx.run.id);
    for (let i = 0; i < 5 && res.status === 'yielded'; i++) res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    expect(s.providerCalls).toHaveLength(4);
    const toolMsgs = (await getRecentMessages(s.h.db, fx.session.id, 30)).filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(4);
    expect(toolMsgs[0]!.is_error).toBe(0);
    expect(toolMsgs[2]!.is_error).toBe(0);
    expect(toolMsgs[3]!.is_error).toBe(1);
    expect(toolMsgs[3]!.content).toMatch(/loop protection/);
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.result_text).toContain('step limit (4 steps)');
    void counter;
  });

  it('schedules a retry for transient provider failures and succeeds on the next slice', async () => {
    const s = await setup({
      script: [
        () => jsonResponse({ error: { message: 'upstream overloaded' } }, 503),
        () => openAiText('Recovered after retry.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Hello', { providerId: s.providerId });
    const before = Date.now();
    const first = await slice(s, fx.run.id);
    expect(first.status).toBe('yielded');
    expect(first.detail).toBe('provider retry scheduled');
    const queued = (await getRun(s.h.db, fx.run.id))!;
    expect(queued.status).toBe('queued');
    expect(queued.resume_at).toBeGreaterThanOrEqual(before + 1900);
    expect(queued.resume_at).toBeLessThan(before + 5000);
    expect(runStateOf(queued).retryCount).toBe(1);
    expect(queued.error).toBeNull();
    // No final answer yet.
    expect(await getRecentMessages(s.h.db, fx.session.id, 10)).toHaveLength(1);

    const second = await slice(s, fx.run.id);
    expect(second.status).toBe('completed');
    const done = (await getRun(s.h.db, fx.run.id))!;
    expect(done.status).toBe('completed');
    expect(done.result_text).toBe('Recovered after retry.');
    expect(runStateOf(done).retryCount).toBe(0);
    expect(s.providerCalls).toHaveLength(2);
  });

  it('fails the run after 3 transient provider failures and delivers a clear error', async () => {
    const fail = () => () => jsonResponse({ error: { message: 'service unavailable' } }, 503);
    const s = await setup({ script: [fail(), fail(), fail()] });
    const fx = await startTestRun(s.h, 'Hello', { providerId: s.providerId });
    expect((await slice(s, fx.run.id)).status).toBe('yielded');
    expect((await slice(s, fx.run.id)).status).toBe('yielded');
    expect((await getRun(s.h.db, fx.run.id))!.status).toBe('queued');
    const third = await slice(s, fx.run.id);
    expect(third.status).toBe('failed');
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('failed');
    expect(run.error).toContain('service unavailable');
    expect(run.result_text).toContain('kept failing');
    expect(run.result_text).toContain('service unavailable');
    expect(run.finished_at).toBeTruthy();
    const finalEdit = s.tg.methods('editMessageText').at(-1)!;
    expect(finalEdit.params.text).toContain('kept failing');
  });

  it('does not retry non-retryable provider errors (401) and reports them', async () => {
    const s = await setup({
      script: [() => jsonResponse({ error: { message: 'Incorrect API key provided' } }, 401)],
    });
    const fx = await startTestRun(s.h, 'Hello', { providerId: s.providerId });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('failed');
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('failed');
    expect(run.error).toContain('/apikey');
    expect(run.result_text).toContain('/apikey');
    expect(s.providerCalls).toHaveLength(1);
  });
});

describe('agent engine: budgets, resumability and cancellation', () => {
  it('yields when the subrequest budget is low and resumes cleanly in a fresh invocation', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'call_r', name: 'calc', arguments: { expression: '21 * 2' } }]),
        () => openAiText('Resumed and finished: 42.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Compute 21*2', { providerId: s.providerId });

    // Budget 15 lets the first model call happen (and persist the tool call) but yields before executing the tool.
    const first = await slice(s, fx.run.id, 15);
    expect(first.status).toBe('yielded');
    const paused = (await getRun(s.h.db, fx.run.id))!;
    expect(paused.status).toBe('queued');
    expect(paused.lease_owner).toBeNull();
    expect(paused.step_count).toBe(1);
    expect(s.providerCalls).toHaveLength(1);
    // The assistant tool call is persisted but has no tool result yet.
    let msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1]!.tool_calls).toContain('calc');

    // Resume with a fresh budget: the unresolved tool call is derived from persisted messages and executed.
    const second = await slice(s, fx.run.id, 42);
    expect(second.status).toBe('completed');
    const done = (await getRun(s.h.db, fx.run.id))!;
    expect(done.status).toBe('completed');
    expect(done.result_text).toBe('Resumed and finished: 42.');
    expect(s.providerCalls).toHaveLength(2);
    msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(msgs[2]!.content).toBe('21 * 2 = 42');
    // The same model call was not duplicated.
    expect(s.providerCalls[0]!.json().messages.filter((m: any) => m.role === 'user')).toHaveLength(1);
    const secondReq = s.providerCalls[1]!.json();
    expect(secondReq.messages.filter((m: any) => m.role === 'assistant')).toHaveLength(1);
    // The tool execution was narrated step by step (start with arguments, then result), and the
    // final answer replaced the "writing the final answer" placeholder.
    const sentTexts = s.tg.methods('sendMessage').map((c) => String(c.params.text));
    expect(sentTexts.some((txt) => txt.includes('Task accepted'))).toBe(true);
    expect(sentTexts.some((txt) => txt.includes('Running <b>calc</b>') && txt.includes('21 * 2'))).toBe(true);
    expect(sentTexts.some((txt) => txt.includes('finished in') && txt.includes('21 * 2 = 42'))).toBe(true);
    expect(sentTexts.some((txt) => txt.includes('writing the final answer'))).toBe(true);
    expect(s.tg.methods('editMessageText').at(-1)!.params.text).toContain('Resumed and finished: 42.');
  });

  it('defers a tool whose estimated cost exceeds the remaining budget (suspends before running it)', async () => {
    const searchHtml = '<a class="result__a" href="https://example.com/a">A Result</a><a class="result__snippet">Snippet A</a>';
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'ws1', name: 'web_search', arguments: { query: 'cloudflare workers free', limit: 2 } }]),
        () => openAiText('Found it.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Search the web', { providerId: s.providerId });

    // Budget 22: call 1 happens, but web_search needs an estimated 9 subrequests and is deferred.
    const first = await slice(s, fx.run.id, 22);
    expect(first.status).toBe('yielded');
    expect(first.detail).toContain('tool budget');
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);

    // Resume with a full budget and a mocked search endpoint.
    s.script.unshift(() => openAiText('Found it.'));
    installFetch([
      s.tg.route,
      (call) => {
        if (call.url.startsWith(TEST_PROVIDER_BASE)) {
          s.providerCalls.push(call);
          const next = s.script.shift();
          if (!next) throw new Error('No scripted provider response left');
          return next(call);
        }
        if (call.url.startsWith('https://html.duckduckgo.com/html/')) {
          return new Response(searchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return undefined;
      },
    ]);
    const second = await slice(s, fx.run.id, 42);
    expect(second.status).toBe('completed');
    const done = (await getRun(s.h.db, fx.run.id))!;
    expect(done.result_text).toBe('Found it.');
    const toolMsg = (await getRecentMessages(s.h.db, fx.session.id, 20)).find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toContain('https://example.com/a');
    expect(toolMsg.is_error).toBe(0);
  });

  it('cancels a run with an unresolved tool call, writes cancel notes and expires approvals', async () => {
    const s = await setup({
      script: [() => openAiToolCalls([{ id: 'c_cancel', name: 'web_search', arguments: { query: 'never runs' } }])],
    });
    const fx = await startTestRun(s.h, 'Long task', { providerId: s.providerId });
    const first = await slice(s, fx.run.id, 15);
    expect(first.status).toBe('yielded');
    expect((await getRecentMessages(s.h.db, fx.session.id, 20)).map((m) => m.role)).toEqual(['user', 'assistant']);

    await updateRun(s.h.db, fx.run.id, { cancel_requested: 1 });
    const res = await slice(s, fx.run.id, 42);
    expect(res.status).toBe('cancelled');
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('cancelled');
    expect(run.result_text).toContain('cancelled by the owner');
    expect(run.finished_at).toBeTruthy();
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(msgs[2]!.content).toContain('Cancelled by the owner');
    expect(msgs[2]!.is_error).toBe(1);
    expect(msgs[3]!.content).toContain('cancelled by the owner');
    // The web_search tool was never executed and the model was not called again.
    expect(s.providerCalls).toHaveLength(1);
    const finalEdit = s.tg.methods('editMessageText').at(-1)!;
    expect(finalEdit.params.text).toContain('cancelled by the owner');
  });

  it('does not run the same run twice concurrently (lease protection)', async () => {
    const s = await setup({ script: [() => openAiText('ok')] });
    const fx = await startTestRun(s.h, 'hi', { providerId: s.providerId });
    // Simulate another invocation holding a live lease.
    await updateRun(s.h.db, fx.run.id, { status: 'running', lease_owner: 'other-worker', lease_until: Date.now() + 60_000 });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('busy');
    expect(s.providerCalls).toHaveLength(0);
    // Once the lease expires the run can be picked up again.
    await updateRun(s.h.db, fx.run.id, { status: 'queued', lease_until: Date.now() - 1000 });
    const res2 = await slice(s, fx.run.id);
    expect(res2.status).toBe('completed');
  });

  it('recovers missing session and missing provider/model/credentials with friendly failures', async () => {
    // No provider configured.
    {
      const s = await setup({ provider: false });
      const fx = await startTestRun(s.h, 'Hello');
      const res = await slice(s, fx.run.id);
      expect(res.status).toBe('failed');
      const run = (await getRun(s.h.db, fx.run.id))!;
      expect(run.status).toBe('failed');
      expect(run.result_text).toContain('No AI provider is configured yet');
      expect(run.error).toBe('No AI provider is configured.');
      expect(s.providerCalls).toHaveLength(0);
      const msgs = await getRecentMessages(s.h.db, fx.session.id, 10);
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(msgs[1]!.content).toContain('No AI provider is configured yet');
    }
    // Undecryptable API key.
    {
      const s = await setup({ provider: false });
      await insertProviderRow(s.h, 'p_badkey', 'BrokenAI', 'v1:not-a-valid-ciphertext');
      const fx = await startTestRun(s.h, 'Hello', { providerId: 'p_badkey' });
      const res = await slice(s, fx.run.id);
      expect(res.status).toBe('failed');
      const run = (await getRun(s.h.db, fx.run.id))!;
      expect(run.result_text).toContain('BrokenAI');
      expect(run.result_text).toContain('/apikey');
      expect(s.providerCalls).toHaveLength(0);
    }
    // Missing model.
    {
      const h = await createHarness();
      const providerId = await addTestProvider(h, { model: null });
      const tg = new FakeTelegram();
      const calls: FetchCall[] = [];
      installFetch([
        tg.route,
        (call) => {
          calls.push(call);
          return jsonResponse({ choices: [{ message: { content: 'nope' } }] });
        },
      ]);
      const fx = await startTestRun(h, 'Hello', { providerId });
      // Clear the agent's fallback model too.
      await h.db.run("UPDATE agents SET model_id = NULL, provider_id = NULL WHERE owner_id = '*'");
      const res = await runSlice({ env: h.env, cfg: h.cfg, budget: new Budget(42), box: h.box, mode: 'webhook' }, fx.run.id);
      expect(res.status).toBe('failed');
      expect((await getRun(h.db, fx.run.id))!.result_text).toContain('No model is selected');
      expect(calls).toHaveLength(0);
    }
    // Missing session row.
    {
      const s = await setup({ script: [() => openAiText('never')] });
      const fx = await startTestRun(s.h, 'Hello', { providerId: s.providerId });
      await s.h.db.run('DELETE FROM sessions WHERE id = ?', fx.session.id);
      const res = await slice(s, fx.run.id);
      expect(res.status).toBe('failed');
      const run = (await getRun(s.h.db, fx.run.id))!;
      expect(run.status).toBe('failed');
      expect(run.error).toBe('Session missing');
    }
  });
});

describe('agent engine: approvals', () => {
  async function setupProject(s: EngineSetup, fx: { session: { id: string } }) {
    const project = await createProject(s.h.db, s.h.ownerId, { name: 'Approval Demo' });
    await putFile({
      db: s.h.db,
      ownerId: s.h.ownerId,
      project,
      rawPath: 'notes.txt',
      content: 'line one\nline two\n',
      action: 'create',
      source: 'user',
    });
    await updateSession(s.h.db, s.h.ownerId, fx.session.id, { project_id: project.id });
    return project;
  }

  it('pauses for approval and executes file_delete after the owner approves', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'del_1', name: 'file_delete', arguments: { path: 'notes.txt', reason: 'cleanup' } }]),
        () => openAiText('Deleted notes.txt as approved.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Delete notes.txt', { providerId: s.providerId });
    const project = await setupProject(s, fx);

    const first = await slice(s, fx.run.id);
    expect(first.status).toBe('waiting_approval');
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('waiting_approval');
    expect(run.lease_owner).toBeNull();

    // Approval row and Telegram prompt with approve/deny buttons.
    const approvals = await listApprovalsForRun(s.h.db, fx.run.id);
    expect(approvals).toHaveLength(1);
    const approval = approvals[0]!;
    expect(approval.status).toBe('pending');
    expect(approval.tool_name).toBe('file_delete');
    expect(approval.summary).toContain('Delete file "notes.txt"');
    expect(approval.preview).toContain('Project: Approval Demo');
    const prompt = s.tg.methods('sendMessage').find((c) => c.params.reply_markup?.inline_keyboard)!;
    expect(prompt).toBeTruthy();
    expect(prompt.params.text).toContain('Approval needed');
    expect(prompt.params.reply_markup.inline_keyboard[0]).toEqual([
      { text: '✅ Approve', callback_data: `apr:${approval.id}` },
      { text: '❌ Deny', callback_data: `deny:${approval.id}` },
    ]);
    // The destructive tool did not run yet; the model was called only once.
    expect(await getFileRow(s.h.db, project.id, 'notes.txt')).not.toBeNull();
    expect(s.providerCalls).toHaveLength(1);
    // A pending approval keeps the run parked: another slice refuses to touch it (lease guard)
    // and no duplicate approval or prompt is created.
    const again = await slice(s, fx.run.id);
    expect(again.status).toBe('busy');
    expect((await getRun(s.h.db, fx.run.id))!.status).toBe('waiting_approval');
    expect(await listApprovalsForRun(s.h.db, fx.run.id)).toHaveLength(1);
    expect(s.tg.methods('sendMessage').filter((c) => c.params.reply_markup?.inline_keyboard)).toHaveLength(1);

    // Owner taps Approve; the callback handler flips the approval and re-queues the run.
    expect(await decideApproval(s.h.db, approval.id, 'approved')).toBe(true);
    expect((await getApproval(s.h.db, approval.id))!.status).toBe('approved');
    await updateRun(s.h.db, fx.run.id, { status: 'queued' });

    const second = await slice(s, fx.run.id);
    expect(second.status).toBe('completed');
    const done = (await getRun(s.h.db, fx.run.id))!;
    expect(done.status).toBe('completed');
    expect(done.result_text).toBe('Deleted notes.txt as approved.');
    expect(await getFileRow(s.h.db, project.id, 'notes.txt')).toBeNull();
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    const toolMsg = msgs.find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toContain('Deleted notes.txt');
    expect(toolMsg.is_error).toBe(0);
    const req2 = s.providerCalls[1]!.json();
    expect(req2.messages.find((m: any) => m.role === 'tool').content).toContain('Deleted notes.txt');
  });

  it('records a denied tool result when the owner denies and keeps the file', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'del_2', name: 'file_delete', arguments: { path: 'notes.txt' } }]),
        () => openAiText('Understood, I left the file alone.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Delete notes.txt', { providerId: s.providerId });
    const project = await setupProject(s, fx);
    expect((await slice(s, fx.run.id)).status).toBe('waiting_approval');
    const approval = (await listApprovalsForRun(s.h.db, fx.run.id))[0]!;
    expect(await decideApproval(s.h.db, approval.id, 'denied')).toBe(true);
    // Deciding twice is a no-op.
    expect(await decideApproval(s.h.db, approval.id, 'approved')).toBe(false);
    await updateRun(s.h.db, fx.run.id, { status: 'queued' });

    const second = await slice(s, fx.run.id);
    expect(second.status).toBe('completed');
    expect(await getFileRow(s.h.db, project.id, 'notes.txt')).not.toBeNull();
    const toolMsg = (await getRecentMessages(s.h.db, fx.session.id, 20)).find((m) => m.role === 'tool')!;
    expect(toolMsg.is_error).toBe(1);
    expect(toolMsg.content).toBe('Error: Action denied by the owner. Do not retry this action unless the owner explicitly asks for it.');
    const req2 = s.providerCalls[1]!.json();
    expect(req2.messages.find((m: any) => m.role === 'tool').content).toContain('denied by the owner');
    expect((await getRun(s.h.db, fx.run.id))!.result_text).toBe('Understood, I left the file alone.');
  });
});

describe('agent engine: delivery', () => {
  it('chunks long final answers and sends queued workspace files as documents', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'send_1', name: 'file_send', arguments: { path: 'report.md' } }]),
        () => openAiText(`# Report\n\n${(`${'A'.repeat(1700)}.\n\n${'B'.repeat(1700)}.\n\n${'C'.repeat(1700)}.`)}`),
      ],
    });
    const fx = await startTestRun(s.h, 'Send me the report', { providerId: s.providerId });
    const project = await createProject(s.h.db, s.h.ownerId, { name: 'Delivery' });
    await putFile({
      db: s.h.db,
      ownerId: s.h.ownerId,
      project,
      rawPath: 'report.md',
      content: 'Report body for delivery.\n',
      action: 'create',
      source: 'user',
    });
    await updateSession(s.h.db, s.h.ownerId, fx.session.id, { project_id: project.id });

    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    const run = (await getRun(s.h.db, fx.run.id))!;
    expect(run.status).toBe('completed');
    const state = runStateOf(run) as RunState;
    expect(state.chunksSent).toBeGreaterThanOrEqual(2);
    expect(state.docsSent).toBe(1);

    // First chunk replaces the "writing the final answer" placeholder; the remaining chunks are sent as new messages.
    const edits = s.tg.methods('editMessageText').filter((c) => String(c.params.text).includes('<b>Report</b>'));
    expect(edits.length).toBeGreaterThanOrEqual(1);
    const sends = s.tg.methods('sendMessage');
    const isChunk = (text: string) =>
      text.includes('<b>Report</b>') || text.includes('A'.repeat(100)) || text.includes('B'.repeat(100)) || text.includes('C'.repeat(100));
    const chunkSends = sends.filter((c) => isChunk(String(c.params.text)));
    // 1 chunk edited into the placeholder + (chunksSent - 1) chunks sent as new messages.
    expect(chunkSends.length).toBe(state.chunksSent! - 1);
    expect(sends.some((c) => String(c.params.text).includes('writing the final answer'))).toBe(true);
    const chunkTexts = [...edits.map((c) => String(c.params.text)), ...chunkSends.map((c) => String(c.params.text))];
    const joined = chunkTexts.join('\n');
    expect(joined).toContain('A'.repeat(100));
    expect(joined).toContain('B'.repeat(100));
    expect(joined).toContain('C'.repeat(100));
    for (const chunk of chunkTexts) expect(chunk.length).toBeLessThan(4200);

    const docs = s.tg.methods('sendDocument');
    expect(docs).toHaveLength(1);
    expect(docs[0]!.params.document.name).toBe('report.md');
    expect(docs[0]!.params.document.content).toBe('Report body for delivery.\n');
    expect(docs[0]!.params.caption).toContain('report.md');
  });

  it('falls back to plain text when Telegram rejects HTML formatting', async () => {
    const s = await setup({ script: [() => openAiText('Answer with <angle> & **bold**')] });
    let rejectedOnce = false;
    s.tg.override = (method, params) => {
      // Reject only the HTML-rendered final answer, not the earlier plain-text progress edits.
      if (method === 'editMessageText' && String(params.text ?? '').includes('Answer with') && !rejectedOnce) {
        rejectedOnce = true;
        return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: can't parse entities: unsupported start tag" }, 400);
      }
      return null;
    };
    const fx = await startTestRun(s.h, 'hi', { providerId: s.providerId });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    const edits = s.tg.methods('editMessageText').filter((c) => String(c.params.text).includes('Answer with'));
    expect(edits.length).toBeGreaterThanOrEqual(2);
    expect(edits[0]!.params.parse_mode).toBe('HTML');
    const plainFallback = edits.find((c) => !c.params.parse_mode)!;
    expect(plainFallback).toBeTruthy();
    expect(plainFallback.params.text).toContain('Answer with <angle> & bold');
  });

  it('resumes delivery of an already-generated final answer without calling the model again', async () => {
    const s = await setup({ script: [() => openAiText('Final answer ready.')] });
    const fx = await startTestRun(s.h, 'hi', { providerId: s.providerId });
    const res = await slice(s, fx.run.id);
    expect(res.status).toBe('completed');
    expect(s.providerCalls).toHaveLength(1);

    // Simulate a crash after the final message was persisted but before delivery finished:
    // reconstruct state with finalMessageId set and chunksSent at 0, and the run queued again.
    const run = (await getRun(s.h.db, fx.run.id))!;
    const state = runStateOf(run);
    state.chunksSent = 0;
    state.terminalStatus = 'completed';
    await updateRun(s.h.db, fx.run.id, { status: 'queued', state_json: JSON.stringify(state), finished_at: null, lease_owner: null, lease_until: null });
    const res2 = await slice(s, fx.run.id);
    expect(res2.status).toBe('completed');
    expect(s.providerCalls).toHaveLength(1); // model was not called a second time
    expect((await getRun(s.h.db, fx.run.id))!.status).toBe('completed');
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 10);
    expect(msgs.filter((m) => m.role === 'assistant')).toHaveLength(1);
  });
});

describe('cron sweeper', () => {
  it('resumes queued runs via runSweep and reports configuration errors without throwing', async () => {
    const s = await setup({
      script: [
        () => openAiToolCalls([{ id: 'sw1', name: 'calc', arguments: { expression: '9 + 9' } }]),
        () => openAiText('Sweeper finished: 18.'),
      ],
    });
    const fx = await startTestRun(s.h, 'Compute 9+9', { providerId: s.providerId });
    // Pause the run with a tiny budget (yields before the model call).
    const first = await slice(s, fx.run.id, 10);
    expect(first.status).toBe('yielded');
    expect((await getRun(s.h.db, fx.run.id))!.status).toBe('queued');

    // Make sure the queued run is due immediately.
    await s.h.db.run('UPDATE runs SET resume_at = 0 WHERE id = ?', fx.run.id);
    const summary = await runSweep(s.h.env);
    expect(summary.found).toBeGreaterThanOrEqual(1);
    const mine = summary.results.find((r) => r.runId === fx.run.id);
    expect(mine?.status).toBe('completed');
    const done = (await getRun(s.h.db, fx.run.id))!;
    expect(done.status).toBe('completed');
    expect(done.result_text).toBe('Sweeper finished: 18.');
    expect(s.providerCalls).toHaveLength(2);
    // The calc tool ran on the resumed slice.
    const msgs = await getRecentMessages(s.h.db, fx.session.id, 20);
    expect(msgs.find((m) => m.role === 'tool')?.content).toBe('9 + 9 = 18');

    // Incomplete configuration is reported, not thrown.
    const brokenEnv = { ...s.h.env, TELEGRAM_BOT_TOKEN: undefined } as unknown as Env;
    const broken = await runSweep(brokenEnv);
    expect(broken.error).toContain('configuration');
  });
});
