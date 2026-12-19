import { HARD_SUBREQUEST_LIMIT } from '../env.js';

export class BudgetExceededError extends Error {
  constructor(public kind: string) {
    super(`Invocation subrequest budget exceeded while attempting: ${kind}`);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Tracks every outgoing subrequest (fetch + D1) made during one Worker
 * invocation. Workers Free allows 50 subrequests per invocation; D1 queries,
 * D1 batches and fetch calls all draw from the same pool.
 *
 * `softLimit` is the budget normal work may use. A small hard-cap reserve is
 * kept so the engine can always persist a consistent state and release its run
 * lease when the soft limit is hit, then let the cron sweeper resume later in
 * a fresh invocation.
 */
export class Budget {
  used = 0;
  readonly hardLimit: number;
  readonly softLimit: number;

  constructor(softLimit = 42, hardLimit = HARD_SUBREQUEST_LIMIT) {
    this.hardLimit = Math.min(hardLimit, HARD_SUBREQUEST_LIMIT);
    this.softLimit = Math.min(softLimit, this.hardLimit - 4);
  }

  /** Charge one or more subrequests. Throws BudgetExceededError before crossing the hard cap. */
  spend(n = 1, kind = 'request'): void {
    if (this.used + n > this.hardLimit) throw new BudgetExceededError(kind);
    this.used += n;
  }

  /** Non-throwing charge used only for emergency state persistence. */
  trySpend(n = 1): boolean {
    if (this.used + n > this.hardLimit) return false;
    this.used += n;
    return true;
  }

  remainingHard(): number {
    return Math.max(0, this.hardLimit - this.used);
  }

  /** How much normal-work budget is left before the soft limit. */
  remainingSoft(): number {
    return Math.max(0, this.softLimit - this.used);
  }

  /** True when `needed` subrequests fit within the soft budget. */
  canAfford(needed: number): boolean {
    return this.used + needed <= this.softLimit;
  }
}
