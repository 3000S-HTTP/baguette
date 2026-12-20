import {
  ProviderError,
  extractErrorDetail,
  isRetryableStatus,
  joinUrl,
  parseArgumentsObject,
  type CallOptions,
  type ChatRequest,
  type ChatResult,
  type ProviderMessage,
  type ProviderToolCall,
  type ResolvedProvider,
} from './types.js';

/** Anthropic Messages API adapter (x-api-key auth, content blocks, tool_use/tool_result). */

export const ANTHROPIC_VERSION = '2023-06-01';

type AnthropicBlock = Record<string, unknown>;

/**
 * Converts provider-neutral messages into Anthropic's format:
 * - system messages are concatenated into the top-level `system` string
 * - tool results become `tool_result` blocks inside user messages
 * - consecutive same-role turns are merged (Anthropic requires alternating roles)
 */
export function toAnthropicMessages(messages: ProviderMessage[]): { system: string; messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> } {
  const systemParts: string[] = [];
  const out: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      out.push({ role, content: blocks });
    }
  };
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content.trim()) systemParts.push(m.content);
      continue;
    }
    if (m.role === 'user') {
      const blocks: AnthropicBlock[] = [];
      for (const img of m.images ?? []) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.dataB64 } });
      }
      blocks.push({ type: 'text', text: m.content || (m.images && m.images.length ? 'Describe this image.' : '(empty)') });
      push('user', blocks);
      continue;
    }
    if (m.role === 'tool') {
      const block: AnthropicBlock = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: m.content || '(no output)',
      };
      if (m.isError) block.is_error = true;
      push('user', [block]);
      continue;
    }
    // assistant
    const blocks: AnthropicBlock[] = [];
    if (m.content) blocks.push({ type: 'text', text: m.content });
    for (const call of m.toolCalls ?? []) {
      blocks.push({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: parseArgumentsObject(call.arguments),
      });
    }
    push('assistant', blocks);
  }
  // Anthropic expects the first message to be from the user.
  if (out.length && out[0]!.role === 'assistant') {
    out.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  }
  return { system: systemParts.join('\n\n'), messages: out };
}

export function buildAnthropicBody(provider: ResolvedProvider, req: ChatRequest): Record<string, unknown> {
  const { system, messages } = toAnthropicMessages(req.messages);
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens && req.maxTokens > 0 ? req.maxTokens : 2048,
    messages,
  };
  if (system) body.system = system;
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  if (req.temperature !== null && req.temperature !== undefined) {
    // Anthropic accepts 0..1; clamp higher values from other protocols' conventions.
    body.temperature = Math.min(1, Math.max(0, req.temperature));
  }
  return body;
}

export function parseAnthropicResponse(data: any, secrets: Array<string | null | undefined> = []): ChatResult {
  if (!data || !Array.isArray(data.content)) {
    const detail = extractErrorDetail(JSON.stringify(data ?? {}), secrets);
    throw new ProviderError(`AI provider returned an unexpected Anthropic response${detail ? `: ${detail}` : ''}`, null, true, 'parse');
  }
  let text = '';
  const toolCalls: ProviderToolCall[] = [];
  for (const block of data.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      text += (text ? '\n' : '') + block.text;
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      let args = '{}';
      try {
        args = JSON.stringify(block.input ?? {});
      } catch {
        args = '{}';
      }
      toolCalls.push({
        id: typeof block.id === 'string' && block.id ? block.id : `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        name: block.name,
        arguments: args,
      });
    }
  }
  const stop = String(data.stop_reason ?? '');
  const finishReason = toolCalls.length
    ? 'tool_calls'
    : stop === 'max_tokens'
      ? 'length'
      : stop === 'end_turn' || stop === 'stop_sequence'
        ? 'stop'
        : 'other';
  const usage = data.usage
    ? {
        input: typeof data.usage.input_tokens === 'number' ? data.usage.input_tokens : undefined,
        output: typeof data.usage.output_tokens === 'number' ? data.usage.output_tokens : undefined,
      }
    : undefined;
  return { text: text.trim(), toolCalls, finishReason, usage };
}

export async function callAnthropic(
  provider: ResolvedProvider,
  req: ChatRequest,
  opts: CallOptions = {},
): Promise<ChatResult> {
  const url = joinUrl(provider.baseUrl, '/messages');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    ...provider.headers,
  };
  if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 45_000, 1000), 120_000);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const secrets = [provider.apiKey, ...(opts.secrets ?? [])];
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildAnthropicBody(provider, req)),
      signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new ProviderError(
      aborted
        ? `AI provider (${provider.name}) did not respond in time.`
        : `Could not reach AI provider (${provider.name}): ${error instanceof Error ? error.message.split('\n')[0] : 'network error'}`,
      null,
      true,
      aborted ? 'timeout' : 'network',
    );
  }
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    throw new ProviderError(`AI provider (${provider.name}) closed the connection while responding.`, response.status, true, 'network');
  }
  if (!response.ok) {
    const detail = extractErrorDetail(rawText, secrets);
    let message: string;
    if (response.status === 401 || response.status === 403) {
      message = `AI provider (${provider.name}) rejected the API key (HTTP ${response.status}). Update it with /apikey.`;
    } else if (response.status === 404) {
      message = `AI provider (${provider.name}) returned HTTP 404 - check the Base URL and model name${detail ? ` (${detail})` : ''}.`;
    } else if (response.status === 429) {
      message = `AI provider (${provider.name}) is rate limiting or out of quota (HTTP 429)${detail ? `: ${detail}` : ''}.`;
    } else if (response.status === 529 || response.status === 503) {
      message = `AI provider (${provider.name}) is temporarily overloaded (HTTP ${response.status}).`;
    } else if (response.status === 400) {
      message = `AI provider (${provider.name}) rejected the request (HTTP 400)${detail ? `: ${detail}` : ''}.`;
    } else {
      message = `AI provider (${provider.name}) error HTTP ${response.status}${detail ? `: ${detail}` : ''}.`;
    }
    throw new ProviderError(message, response.status, isRetryableStatus(response.status) || response.status === 529, 'http');
  }
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new ProviderError(`AI provider (${provider.name}) returned invalid JSON. Check that the Base URL points to an Anthropic-compatible API.`, response.status, false, 'parse');
  }
  return parseAnthropicResponse(data, secrets);
}
