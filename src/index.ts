import {
  ConfigError,
  configStatus,
  parseOwnerIds,
  resolveConfig,
  type Env,
  type ExecutionContext,
  type ScheduledController,
} from './env.js';
import { logError, logEvent } from './core/redact.js';
import { runSweep } from './agent/sweeper.js';
import { handleTelegramWebhook } from './telegram/webhook.js';

/** JSON response helper. Never includes configuration values. */
function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** GET /health — reports only whether each required name is present, never values. */
export function healthResponse(env: Env): Response {
  const status = configStatus(env);
  const missing = Object.entries(status)
    .filter(([, present]) => !present)
    .map(([name]) => name);
  return json(
    {
      ok: missing.length === 0,
      service: 'baguette',
      version: '1.0.0',
      // Safe diagnostics: feature markers and how many numeric owner ids parsed (never the ids themselves).
      features: ['multi-owner', 'live-narration', 'skills-create', 'mcp', 'media', 'vision'],
      owners: parseOwnerIds(env.TELEGRAM_OWNER_ID).length,
      config: status,
      missing,
      time: new Date().toISOString(),
    },
    missing.length === 0 ? 200 : 503,
  );
}

export async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/health') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ ok: false, error: 'method_not_allowed' }, 405);
    return healthResponse(env);
  }

  if (url.pathname === '/telegram/webhook') {
    let cfg;
    try {
      cfg = resolveConfig(env);
    } catch (error) {
      if (error instanceof ConfigError) {
        logError('worker.config_incomplete', error, { missing: error.missing.join(',') });
        return json({ ok: false, error: 'configuration_incomplete', missing: error.missing }, 503);
      }
      throw error;
    }
    return handleTelegramWebhook(request, env, ctx, cfg);
  }

  if (url.pathname === '/' && request.method === 'GET') {
    return json({ ok: true, service: 'baguette', routes: ['GET /health', 'POST /telegram/webhook'] }, 200);
  }

  return json({ ok: false, error: 'not_found' }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleFetch(request, env, ctx);
    } catch (error) {
      logError('worker.fetch_failed', error, { path: new URL(request.url).pathname });
      return json({ ok: false, error: 'internal_error' }, 500);
    }
  },

  /**
   * Cron Trigger (`* * * * *`): resumes queued/running/cancelled runs in a fresh
   * invocation with a full subrequest budget, and prunes old dedupe rows.
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const summary = await runSweep(env, ctx);
      logEvent('cron.sweep', {
        cron: controller.cron,
        found: summary.found,
        completed: summary.results.filter((r) => r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled').length,
        yielded: summary.results.filter((r) => r.status === 'yielded').length,
        pruned: summary.pruned ?? false,
        error: summary.error ?? null,
      });
    } catch (error) {
      logError('cron.failed', error);
    }
  },
};
