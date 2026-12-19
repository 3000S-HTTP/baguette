import type { Budget } from '../core/budget.js';
import { BudgetExceededError } from '../core/budget.js';
import { callAnthropic } from './anthropic.js';
import { callOpenAiCompatible } from './openai.js';
import { callOpenAiResponses } from './responses.js';
import {
  ProviderError,
  type CallOptions,
  type ChatRequest,
  type ChatResult,
  type ResolvedProvider,
} from './types.js';

export * from './types.js';

/** Dispatches a chat completion to the provider's protocol adapter. */
export async function callAdapter(
  provider: ResolvedProvider,
  req: ChatRequest,
  opts: CallOptions = {},
): Promise<ChatResult> {
  switch (provider.protocol) {
    case 'anthropic':
      return callAnthropic(provider, req, opts);
    case 'responses':
      return callOpenAiResponses(provider, req, opts);
    case 'openai':
    default:
      return callOpenAiCompatible(provider, req, opts);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calls the provider with bounded retries for retryable failures (408/409/425/429/5xx/network/timeout).
 * Every HTTP attempt charges one subrequest against `budget`. Does not retry 400/401/403/404 or
 * configuration/parse errors (except "unexpected payload" parse errors flagged retryable).
 */
export async function callProvider(
  provider: ResolvedProvider,
  req: ChatRequest,
  opts: CallOptions & { budget?: Budget } = {},
): Promise<ChatResult> {
  const maxRetries = Math.max(0, Math.min(opts.maxRetries ?? 1, 3));
  const budget = opts.budget;
  let lastError: ProviderError | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (budget) {
      try {
        budget.spend(1, 'provider');
      } catch (error) {
        if (error instanceof BudgetExceededError) throw error;
        throw error;
      }
    }
    try {
      opts.onAttempt?.(attempt + 1);
      return await callAdapter(provider, req, opts);
    } catch (error) {
      if (error instanceof BudgetExceededError) throw error;
      if (!(error instanceof ProviderError)) throw error;
      lastError = error;
      if (!error.retryable || attempt >= maxRetries) break;
      // Do not sleep if the remaining time budget cannot fit another attempt.
      const wait = attempt === 0 ? 600 : 1400;
      if (opts.signal?.aborted) break;
      await sleep(wait);
    }
  }
  throw lastError ?? new ProviderError(`AI provider (${provider.name}) failed.`, null, false, 'config');
}

/** Lists model ids from an OpenAI/Anthropic-compatible provider for the /model picker. */
export async function listProviderModels(
  provider: ResolvedProvider,
  opts: { timeoutMs?: number; secrets?: Array<string | null | undefined> } = {},
): Promise<string[]> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json', ...provider.headers };
  let url: string;
  if (provider.protocol === 'anthropic') {
    url = `${base}/models`;
    headers['anthropic-version'] = '2023-06-01';
    if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
  } else {
    url = `${base}/models`;
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  }
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 15_000, 25_000)) });
  } catch {
    throw new ProviderError(`Could not reach ${provider.name} to list models.`, null, true, 'network');
  }
  if (!response.ok) {
    throw new ProviderError(
      `Could not list models from ${provider.name} (HTTP ${response.status}). You can still type a model id manually.`,
      response.status,
      false,
      'http',
    );
  }
  let data: any;
  try {
    data = await response.json();
  } catch {
    throw new ProviderError('The models endpoint returned invalid JSON.', response.status, false, 'parse');
  }
  const items: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
  const ids = items
    .map((item) => (typeof item === 'string' ? item : typeof item?.id === 'string' ? item.id : typeof item?.name === 'string' ? item.name : ''))
    .filter((id): id is string => Boolean(id && id.length <= 120))
    .slice(0, 60);
  return Array.from(new Set(ids));
}
