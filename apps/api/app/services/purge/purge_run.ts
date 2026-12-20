import type { Clock } from '#services/clock'

/**
 * How much one run may delete. What does not fit waits for the next day, so
 * a backlog never holds the process: the scheduler runs its jobs one after
 * the other, and reminders are sent at most 15 minutes late.
 */
export interface PurgeLimits {
  /** Rows one bulk `DELETE` removes, in its own transaction. */
  rowsPerBatch: number
  /** Rows of one kind a run removes in bulk. */
  rowsPerRun: number
  /** Trips, accounts or documents (each its own transaction) a run goes through. */
  itemsPerRun: number
  /** No new batch or item starts after this long. */
  budgetMs: number
}

export const PURGE_LIMITS: PurgeLimits = {
  rowsPerBatch: 500,
  rowsPerRun: 10_000,
  itemsPerRun: 200,
  budgetMs: 5 * 60_000,
}

/** One run of a purge job: the `now` every rule is evaluated at, and how far it may go. */
export class PurgeRun {
  readonly #startedAt: number

  constructor(
    readonly now: Date,
    private readonly clock: Clock,
    readonly limits: PurgeLimits = PURGE_LIMITS
  ) {
    this.#startedAt = clock.now().getTime()
  }

  get outOfTime(): boolean {
    return this.clock.now().getTime() - this.#startedAt >= this.limits.budgetMs
  }
}
