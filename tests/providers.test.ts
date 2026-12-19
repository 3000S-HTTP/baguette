import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/core/budget.js';
import {
  callProvider,
  listProviderModels,
  ProviderError,
  validateCustomHeaders,
  type ChatRequest,
  type ResolvedProvider,
} from '../src/providers/registry.js';
import { buildOpenAiBody, parseOpenAiResponse } from '../src/providers/openai.js';
import { ANTHROPIC_VERSION, buildAnthropicBody, parseAnthropicResponse, toAnthropicMessages } from '../src/providers/anthropic.js';
import { buildResponsesBody, parseResponsesResponse } from '../src/providers/responses.js';
import { installFetch, jsonResponse, TEST_API_KEY, TEST_PROVIDER_BASE } from './helpers/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function provider(overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  return {
    id: 'p_test',
    name: 'TestAI',
    protocol: 'openai',
    baseUrl: TEST_PROVIDER_BASE,
    apiKey: TEST_API_KEY,
    headers: {},
    defaultModel: 'test-model',
    temperature: null,
    maxTokens: null,
    ...overrides,
  };
}

const sampleRequest: ChatRequest = {
  model: 'test-model',
  messages: [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Hi' },
  ],
  tools: [{ name: 'echo', description: 'Echo text', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
  temperature: 0.3,
  maxTokens: 512,
};

describe('OpenAI-compatible adapter', () => {
  it('builds a chat completions body with tools', () => {
    const body = buildOpenAiBody(provider(), {
      ...sampleRequest,
      messages: [
        ...sampleRequest.messages,
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'echo', arguments: '{"text":"x"}' }] },
        { role: 'tool', toolCallId: 'call_1', name: 'echo', content: 'x' },
      ],
    });
    expect(body.model).toBe('test-model');
    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(512);
    expect(body.tool_choice).toBe('auto');
    expect((body.tools as any[])[0].function.name).toBe('echo');
    const msgs = body.messages as any[];
    expect(msgs[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"text":"x"}' } }],
    });
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'x' });
  });

  it('parses text, tool calls, legacy function_call and finish reasons', () => {
    const text = parseOpenAiResponse({ choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }] });
    expect(text.text).toBe('Hello');
    expect(text.toolCalls).toEqual([]);
    expect(text.finishReason).toBe('stop');

    const tool = parseOpenAiResponse({
      choices: [
        {
          message: { content: null, tool_calls: [{ id: 'abc', type: 'function', function: { name: 'echo', arguments: '{"text":"hi"}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    });
    expect(tool.toolCalls).toEqual([{ id: 'abc', name: 'echo', arguments: '{"text":"hi"}' }]);
    expect(tool.finishReason).toBe('tool_calls');
    expect(tool.usage).toEqual({ input: 3, output: 4 });

    const legacy = parseOpenAiResponse({ choices: [{ message: { function_call: { name: 'echo', arguments: '{}' } } }] });
    expect(legacy.toolCalls[0]!.name).toBe('echo');
    expect(legacy.toolCalls[0]!.id).toMatch(/^call_/);

    const length = parseOpenAiResponse({ choices: [{ message: { content: 'cut' }, finish_reason: 'length' }] });
    expect(length.finishReason).toBe('length');

    expect(() => parseOpenAiResponse({ error: { message: 'bad' } })).toThrow(ProviderError);
  });

  it('sends auth + custom headers and parses the reply', async () => {
    let seen: any = null;
    installFetch([
      async (call) => {
        seen = call;
        return jsonResponse({ choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] });
      },
    ]);
    const result = await callProvider(provider({ headers: { 'X-Title': 'BAGUETTE' } }), sampleRequest, { maxRetries: 0 });
    expect(result.text).toBe('pong');
    expect(seen.url).toBe(`${TEST_PROVIDER_BASE}/chat/completions`);
    expect(seen.method).toBe('POST');
    expect(seen.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(seen.headers['x-title']).toBe('BAGUETTE');
    expect(seen.headers['content-type']).toBe('application/json');
    expect(seen.json().model).toBe('test-model');
  });

  it('returns non-retryable auth errors without leaking the key', async () => {
    let attempts = 0;
    installFetch([
      () => {
        attempts++;
        return jsonResponse({ error: { message: `Incorrect API key provided: ${TEST_API_KEY}` } }, 401);
      },
    ]);
    const budget = new Budget(42);
    await expect(callProvider(provider(), sampleRequest, { budget, maxRetries: 2 })).rejects.toMatchObject({
      name: 'ProviderError',
      retryable: false,
      status: 401,
    });
    expect(attempts).toBe(1);
    expect(budget.used).toBe(1);
    try {
      await callProvider(provider(), sampleRequest, { budget, maxRetries: 0 });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(TEST_API_KEY);
      expect(String((error as Error).message)).toContain('/apikey');
    }
  });

  it('retries retryable failures (429/5xx) and charges budget per attempt', async () => {
    let attempts = 0;
    installFetch([
      () => {
        attempts++;
        if (attempts === 1) return jsonResponse({ error: { message: `rate limited ${TEST_API_KEY}` } }, 429);
        return jsonResponse({ choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }] });
      },
    ]);
    const budget = new Budget(42);
    const result = await callProvider(provider(), sampleRequest, { budget, maxRetries: 1 });
    expect(result.text).toBe('recovered');
    expect(attempts).toBe(2);
    expect(budget.used).toBe(2);
  });

  it('does not leak the API key even when it appears in an error body', async () => {
    installFetch([() => jsonResponse({ error: { message: `bad key ${TEST_API_KEY}` } }, 400)]);
    try {
      await callProvider(provider(), sampleRequest, { maxRetries: 0 });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as Error).message).not.toContain(TEST_API_KEY);
    }
  });
});

describe('Anthropic adapter', () => {
  it('converts messages: system prompt, tool_use and tool_result blocks, role merging', () => {
    const converted = toAnthropicMessages([
      { role: 'system', content: 'Sys A' },
      { role: 'system', content: 'Sys B' },
      { role: 'user', content: 'Do it' },
      { role: 'assistant', content: 'Sure', toolCalls: [{ id: 't1', name: 'echo', arguments: '{"text":"a"}' }] },
      { role: 'tool', toolCallId: 't1', name: 'echo', content: 'a' },
      { role: 'tool', toolCallId: 't2', name: 'echo', content: 'Error: nope', isError: true },
    ]);
    expect(converted.system).toBe('Sys A\n\nSys B');
    expect(converted.messages).toHaveLength(3);
    expect(converted.messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Do it' }] });
    expect(converted.messages[1]!.role).toBe('assistant');
    expect(converted.messages[1]!.content).toEqual([
      { type: 'text', text: 'Sure' },
      { type: 'tool_use', id: 't1', name: 'echo', input: { text: 'a' } },
    ]);
    expect(converted.messages[2]!.role).toBe('user');
    expect(converted.messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 't1', content: 'a' },
      { type: 'tool_result', tool_use_id: 't2', content: 'Error: nope', is_error: true },
    ]);
  });

  it('builds body with default max_tokens and clamped temperature', () => {
    const body = buildAnthropicBody(provider({ protocol: 'anthropic' }), { ...sampleRequest, maxTokens: null, temperature: 1.7 });
    expect(body.max_tokens).toBe(2048);
    expect(body.temperature).toBe(1);
    expect((body.tools as any[])[0].input_schema).toBeDefined();
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
  });

  it('parses Anthropic responses and calls /messages with the right headers', async () => {
    let seen: any = null;
    installFetch([
      async (call) => {
        seen = call;
        return jsonResponse({
          content: [
            { type: 'text', text: 'Checking…' },
            { type: 'tool_use', id: 'toolu_1', name: 'echo', input: { text: 'hi' } },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 12, output_tokens: 7 },
        });
      },
    ]);
    const result = await callProvider(provider({ protocol: 'anthropic' }), sampleRequest, { maxRetries: 0 });
    expect(seen.url).toBe(`${TEST_PROVIDER_BASE}/messages`);
    expect(seen.headers['x-api-key']).toBe(TEST_API_KEY);
    expect(seen.headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.json().system).toBe('You are helpful.');
    expect(result.text).toBe('Checking…');
    expect(result.toolCalls).toEqual([{ id: 'toolu_1', name: 'echo', arguments: '{"text":"hi"}' }]);
    expect(result.finishReason).toBe('tool_calls');
    expect(result.usage).toEqual({ input: 12, output: 7 });
  });

  it('treats 529 overloaded as retryable and 400 as non-retryable', async () => {
    installFetch([() => jsonResponse({ error: { message: 'overloaded' } }, 529)]);
    await expect(callProvider(provider({ protocol: 'anthropic' }), sampleRequest, { maxRetries: 0 })).rejects.toMatchObject({ retryable: true });
    installFetch([() => jsonResponse({ error: { message: 'bad request' } }, 400)]);
    await expect(callProvider(provider({ protocol: 'anthropic' }), sampleRequest, { maxRetries: 0 })).rejects.toMatchObject({
      retryable: false,
      status: 400,
    });
  });

  it('parseAnthropicResponse handles max_tokens and invalid payloads', () => {
    expect(parseAnthropicResponse({ content: [{ type: 'text', text: 'cut' }], stop_reason: 'max_tokens' }).finishReason).toBe('length');
    expect(() => parseAnthropicResponse({ nope: true })).toThrow(ProviderError);
  });
});

describe('OpenAI Responses adapter', () => {
  it('converts tool history into function_call / function_call_output items', () => {
    const body = buildResponsesBody(provider({ protocol: 'responses' }), {
      ...sampleRequest,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_9', name: 'echo', arguments: '{"text":"a"}' }] },
        { role: 'tool', toolCallId: 'call_9', name: 'echo', content: 'a' },
      ],
    });
    expect(body.max_output_tokens).toBe(512);
    expect(body.input).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { type: 'function_call', call_id: 'call_9', name: 'echo', arguments: '{"text":"a"}' },
      { type: 'function_call_output', call_id: 'call_9', output: 'a' },
    ]);
    expect((body.tools as any[])[0]).toEqual({
      type: 'function',
      name: 'echo',
      description: 'Echo text',
      parameters: expect.any(Object),
    });
  });

  it('parses output text and function calls', () => {
    const parsed = parseResponsesResponse({
      status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'Hello' }] },
        { type: 'function_call', call_id: 'fc_1', name: 'echo', arguments: '{"text":"x"}' },
      ],
      usage: { input_tokens: 1, output_tokens: 2 },
    });
    expect(parsed.text).toBe('Hello');
    expect(parsed.toolCalls).toEqual([{ id: 'fc_1', name: 'echo', arguments: '{"text":"x"}' }]);
    expect(parsed.finishReason).toBe('tool_calls');
    expect(parseResponsesResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }).finishReason).toBe('length');
    expect(() => parseResponsesResponse({ output: 'nope' })).toThrow(ProviderError);
  });

  it('calls /responses with bearer auth', async () => {
    let seen: any = null;
    installFetch([
      async (call) => {
        seen = call;
        return jsonResponse({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] });
      },
    ]);
    const result = await callProvider(provider({ protocol: 'responses' }), sampleRequest, { maxRetries: 0 });
    expect(result.text).toBe('done');
    expect(seen.url).toBe(`${TEST_PROVIDER_BASE}/responses`);
    expect(seen.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
  });
});

describe('custom headers validation', () => {
  it('accepts safe headers and rejects forbidden or managed ones', () => {
    const ok = validateCustomHeaders('X-Title: BAGUETTE\nHTTP-Referer: https://example.com\nX-Custom: a:b');
    expect(ok.error).toBeUndefined();
    expect(ok.headers).toEqual({ 'X-Title': 'BAGUETTE', 'HTTP-Referer': 'https://example.com', 'X-Custom': 'a:b' });
    expect(validateCustomHeaders('').headers).toEqual({});
    expect(validateCustomHeaders('Authorization: Bearer x').error).toMatch(/managed/i);
    expect(validateCustomHeaders('x-api-key: abc').error).toMatch(/managed/i);
    expect(validateCustomHeaders('Host: evil.test').error).toMatch(/not allowed/i);
    expect(validateCustomHeaders('Cookie: a=b').error).toMatch(/not allowed/i);
    expect(validateCustomHeaders('Bad Header: x').error).toMatch(/Invalid header name/i);
    expect(validateCustomHeaders('no-colon').error).toMatch(/Invalid header line/i);
    // CRLF is the normal line separator for multi-line header input…
    expect(validateCustomHeaders('X-A: a\r\nX-B: b').headers).toEqual({ 'X-A': 'a', 'X-B': 'b' });
    // …but a bare CR or NUL inside a value is rejected (header injection guard).
    expect(validateCustomHeaders('X-A: a\rInjected: b').error).toMatch(/invalid characters/i);
    expect(validateCustomHeaders('X-A: a\u0000b').error).toMatch(/invalid characters/i);
    const many = Array.from({ length: 13 }, (_, i) => `X-H${i}: v`).join('\n');
    expect(validateCustomHeaders(many).error).toMatch(/Too many/);
  });
});

describe('model listing', () => {
  it('lists models for OpenAI and Anthropic providers with the right headers', async () => {
    const seen: any[] = [];
    installFetch([
      async (call) => {
        seen.push(call);
        if (call.url.endsWith('/models') && call.headers['x-api-key']) {
          return jsonResponse({ data: [{ id: 'claude-a' }, { id: 'claude-b' }, { id: 'claude-a' }] });
        }
        return jsonResponse({ data: [{ id: 'gpt-x' }, { id: 'gpt-y' }] });
      },
    ]);
    const openai = await listProviderModels(provider({ headers: { 'X-Title': 'B' } }));
    expect(openai).toEqual(['gpt-x', 'gpt-y']);
    expect(seen[0].headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(seen[0].headers['x-title']).toBe('B');

    const anthropic = await listProviderModels(provider({ protocol: 'anthropic' }));
    expect(anthropic).toEqual(['claude-a', 'claude-b']);
    expect(seen[1].headers['x-api-key']).toBe(TEST_API_KEY);
    expect(seen[1].headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
  });

  it('throws a helpful ProviderError when listing fails', async () => {
    installFetch([() => jsonResponse({ error: 'nope' }, 404)]);
    await expect(listProviderModels(provider())).rejects.toMatchObject({ status: 404, retryable: false });
  });
});
