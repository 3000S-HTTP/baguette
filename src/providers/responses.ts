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

/** Optional OpenAI Responses API (/responses) adapter — parity with the predecessor BAGUET project. */

export function toResponsesInput(messages: ProviderMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'user' && m.images && m.images.length) {
      const parts: unknown[] = [];
      if (m.content) parts.push({ type: 'input_text', text: m.content });
      for (const img of m.images) {
        parts.push({ type: 'input_image', image_url: `data:${img.mime};base64,${img.dataB64}` });
      }
      input.push({ role: 'user', content: parts });
    } else if (m.role === 'system' || m.role === 'user') {
      input.push({ role: m.role, content: m.content });
    } else if (m.role === 'assistant') {
      if (m.content) input.push({ role: 'assistant', content: m.content });
      for (const call of m.toolCalls ?? []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments || '{}' });
      }
    } else {
      input.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content || '(no output)' });
    }
  }
  return input;
}

export function buildResponsesBody(provider: ResolvedProvider, req: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    input: toResponsesInput(req.messages),
  };
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
  if (req.temperature !== null && req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens) body.max_output_tokens = req.maxTokens;
  return body;
}

export function parseResponsesResponse(data: any, secrets: Array<string | null | undefined> = []): ChatResult {
  if (!data || !Array.isArray(data.output)) {
    const detail = extractErrorDetail(JSON.stringify(data ?? {}), secrets);
    throw new ProviderError(`AI provider returned an unexpected Responses API payload${detail ? `: ${detail}` : ''}`, null, true, 'parse');
  }
  let text = '';
  const toolCalls: ProviderToolCall[] = [];
  for (const item of data.output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text;
        else if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
      }
    } else if (item.type === 'function_call' && typeof item.name === 'string') {
      toolCalls.push({
        id: typeof item.call_id === 'string' && item.call_id ? item.call_id : typeof item.id === 'string' ? item.id : `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        name: item.name,
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
    }
  }
  const incompleteReason = data.incomplete_details?.reason;
  const finishReason = toolCalls.length
    ? 'tool_calls'
    : data.status === 'incomplete' && (incompleteReason === 'max_output_tokens' || !incompleteReason)
      ? 'length'
      : data.status === 'completed' || data.status === 'incomplete'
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

export async function callOpenAiResponses(
  provider: ResolvedProvider,
  req: ChatRequest,
  opts: CallOptions = {},
): Promise<ChatResult> {
  const url = joinUrl(provider.baseUrl, '/responses');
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
      body: JSON.stringify(buildResponsesBody(provider, req)),
      signal,
    });
  } catch {
    throw new ProviderError(`Could not reach AI provider (${provider.name}).`, null, true, 'network');
  }
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    throw new ProviderError(`AI provider (${provider.name}) closed the connection while responding.`, response.status, true, 'network');
  }
  if (!response.ok) {
    const detail = extractErrorDetail(rawText, secrets);
    const message =
      response.status === 401 || response.status === 403
        ? `AI provider (${provider.name}) rejected the API key (HTTP ${response.status}). Update it with /apikey.`
        : `AI provider (${provider.name}) error HTTP ${response.status}${detail ? `: ${detail}` : ''}.`;
    throw new ProviderError(message, response.status, isRetryableStatus(response.status), 'http');
  }
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new ProviderError(`AI provider (${provider.name}) returned invalid JSON.`, response.status, false, 'parse');
  }
  return parseResponsesResponse(data, secrets);
}
