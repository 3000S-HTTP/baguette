import {
  ProviderError,
  extractErrorDetail,
  isRetryableStatus,
  joinUrl,
  type CallOptions,
  type ChatRequest,
  type ChatResult,
  type ProviderMessage,
  type ProviderToolCall,
  type ResolvedProvider,
} from './types.js';

/** OpenAI-compatible /chat/completions adapter (works with most third-party gateways). */

function toOpenAiMessages(messages: ProviderMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const calls = m.toolCalls ?? [];
      if (calls.length) {
        return {
          role: 'assistant',
          content: m.content ? m.content : null,
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: c.arguments || '{}' },
          })),
        };
      }
      return { role: 'assistant', content: m.content };
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === 'user' && m.images && m.images.length) {
      const parts: unknown[] = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const img of m.images) {
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.dataB64}` } });
      }
      return { role: 'user', content: parts };
    }
    return { role: m.role, content: m.content };
  });
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const p = part as Record<string, unknown>;
          if (typeof p.text === 'string') return p.text;
          if (typeof p.content === 'string') return p.content;
        }
        return '';
      })
      .join('');
  }
  return '';
}

export function buildOpenAiBody(provider: ResolvedProvider, req: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: toOpenAiMessages(req.messages),
  };
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = 'auto';
  }
  if (req.temperature !== null && req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens) body.max_tokens = req.maxTokens;
  return body;
}

export function parseOpenAiResponse(data: any, secrets: Array<string | null | undefined> = []): ChatResult {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  if (!choice || typeof choice !== 'object') {
    const errorMessage = typeof data?.error?.message === 'string' ? data.error.message : 'response has no choices';
    throw new ProviderError(`AI provider returned an unexpected response: ${extractErrorDetail(JSON.stringify(data ?? {}), secrets) || errorMessage}`, null, true, 'parse');
  }
  const message = choice.message ?? {};
  const text = textFromContent(message.content);
  const toolCalls: ProviderToolCall[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      if (!raw || typeof raw !== 'object') continue;
      const fn = raw.function ?? {};
      const name = typeof fn.name === 'string' ? fn.name : typeof raw.name === 'string' ? raw.name : '';
      if (!name) continue;
      let args = fn.arguments;
      if (typeof args !== 'string') args = args === undefined || args === null ? '{}' : JSON.stringify(args);
      const id = typeof raw.id === 'string' && raw.id ? raw.id : `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      toolCalls.push({ id, name, arguments: args });
    }
  }
  // Legacy single function_call shape.
  if (!toolCalls.length && message.function_call && typeof message.function_call.name === 'string') {
    const fn = message.function_call;
    toolCalls.push({
      id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      name: fn.name,
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }
  const finishRaw = String(choice.finish_reason ?? '');
  const finishReason = toolCalls.length
    ? 'tool_calls'
    : finishRaw === 'length'
      ? 'length'
      : finishRaw === 'stop' || finishRaw === 'end_turn'
        ? 'stop'
        : finishRaw === 'tool_calls' || finishRaw === 'function_call'
          ? 'tool_calls'
          : 'other';
  const usage = data?.usage
    ? {
        input: typeof data.usage.prompt_tokens === 'number' ? data.usage.prompt_tokens : undefined,
        output: typeof data.usage.completion_tokens === 'number' ? data.usage.completion_tokens : undefined,
      }
    : undefined;
  return { text, toolCalls, finishReason, usage };
}

export async function callOpenAiCompatible(
  provider: ResolvedProvider,
  req: ChatRequest,
  opts: CallOptions = {},
): Promise<ChatResult> {
  const url = joinUrl(provider.baseUrl, '/chat/completions');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...provider.headers,
  };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 45_000, 1000), 120_000);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const secrets = [provider.apiKey, ...(opts.secrets ?? [])];
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildOpenAiBody(provider, req)),
      signal,
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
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
    } else {
      message = `AI provider (${provider.name}) error HTTP ${response.status}${detail ? `: ${detail}` : ''}.`;
    }
    throw new ProviderError(message, response.status, isRetryableStatus(response.status), 'http');
  }
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new ProviderError(`AI provider (${provider.name}) returned invalid JSON. Check that the Base URL points to an OpenAI-compatible API.`, response.status, false, 'parse');
  }
  return parseOpenAiResponse(data, secrets);
}
