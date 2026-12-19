import type { Env, ExecutionContext } from '../env.js';
import { ConfigError, resolveConfig } from '../env.js';
import { Budget, BudgetExceededError } from '../core/budget.js';
import { Db, nowIso } from '../core/db.js';
import { SecretBox } from '../core/crypto.js';
import { logError, logEvent } from '../core/redact.js';
import { listResumableRuns } from '../db/repo.js';
import { runSlice, type SliceResult } from './engine.js';

/** Minutes... days to keep Telegram update ids for deduplication. */
const UPDATE_RETENTION_DAYS = 3;
const MAX_RUNS_PER_TICK = 3;

export type SweepSummary = {
  found: number;
  results: SliceResult[];
  pruned?: boolean;
  error?: string;
};

/**
 * Cron entry point (`* * * * *`). Each tick gets a fresh Workers Free invocation with its own
 * subrequest pool, so it can continue runs that paused mid-way (budget / slice time / crash)
 * and deliver answers that were generated but not yet sent.
 *
 * Every run is leased before work starts, so the cron tick and the webhook invocation (or two
 * cron ticks) can never execute the same run at the same time.
 */
export async function runSweep(env: Env, _ctx?: ExecutionContext): Promise<SweepSummary> {
  let cfg;
  try {
    cfg = resolveConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      logError('sweeper.config', error);
      return { found: 0, results: [], error: 'configuration incomplete' };
    }
    throw error;
  }

  const budget = new Budget(cfg.subrequestBudget);
  const db = new Db(env.DB, budget);
  const box = await SecretBox.fromBase64(cfg.masterKey);
  const nowMs = Date.now();
  const results: SliceResult[] = [];

  /* 1. List runs that need attention. */
  let due: Awaited<ReturnType<typeof listResumableRuns>> = [];
  try {
    due = await listResumableRuns(db, nowMs, MAX_RUNS_PER_TICK);
  } catch (error) {
    if (error instanceof BudgetExceededError) return { found: 0, results };
    logError('sweeper.list_failed', error);
    return { found: 0, results, error: 'could not list runs' };
  }

  if (due.length) logEvent('sweeper.tick', { due: due.length, mode: 'cron' });

  /* 2. Run each due run (the engine shares this invocation's budget and yields cleanly). */
  for (const run of due) {
    if (!budget.canAfford(9)) break;
    try {
      const result = await runSlice({ env, cfg, budget, box, mode: 'cron' }, run.id);
      results.push(result);
    } catch (error) {
      logError('sweeper.slice_failed', error, { run_id: run.id });
    }
  }

  /* 3. Housekeeping: drop old dedupe rows (cheap, best-effort). */
  let pruned = false;
  if (budget.canAfford(1)) {
    try {
      const cutoff = new Date(nowMs - UPDATE_RETENTION_DAYS * 86_400_000).toISOString();
      await db.run('DELETE FROM processed_updates WHERE received_at < ?', cutoff);
      pruned = true;
    } catch {
      /* non-fatal */
    }
  }

  void nowIso;
  return { found: due.length, results, pruned };
}
