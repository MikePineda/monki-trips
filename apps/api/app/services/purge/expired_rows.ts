import db from '@adonisjs/lucid/services/db'
import { PUSH_FAILURE_LIMIT, pushIdleCutoff, syncHorizon } from '#domain/data_retention'
import type { PurgePlan } from '#services/purge/purge_plan'
import type { PurgeRun } from '#services/purge/purge_run'

/** Bookkeeping rows that are deleted in bulk: no files, nothing points at them. */
export type ExpiredKind = 'sync_mutations' | 'user_tokens' | 'push_subscriptions'

type Whole = PurgePlan['whole']
const NOTHING_WHOLE: Whole = { tripIds: [], accountIds: [] }

/**
 * The condition each table's rows are due under, at `now`. Rows of a trip
 * or an account that goes as a whole cascade with it: they are left out.
 */
const CONDITIONS: Record<
  ExpiredKind,
  (now: Date, whole: Whole) => { sql: string; bindings: unknown[] }
> = {
  sync_mutations: (now, { tripIds, accountIds }) => ({
    sql: `created_at < ? and trip_id <> all(?::uuid[]) and user_id <> all(?::uuid[])`,
    bindings: [syncHorizon(now), tripIds, accountIds],
  }),
  user_tokens: (now, { accountIds }) => ({
    sql: '(used_at is not null or expires_at <= ?) and user_id <> all(?::uuid[])',
    bindings: [now, accountIds],
  }),
  push_subscriptions: (now) => ({
    sql: 'failures >= ? and coalesce(last_used_at, created_at) < ?',
    bindings: [PUSH_FAILURE_LIMIT, pushIdleCutoff(now)],
  }),
}

export class ExpiredRows {
  async count(table: ExpiredKind, now: Date, whole = NOTHING_WHOLE): Promise<number> {
    const { sql, bindings } = CONDITIONS[table](now, whole)
    const { rows } = await db.rawQuery<{ rows: { count: string }[] }>(
      `select count(*) as count from ${table} where ${sql}`,
      bindings
    )
    return Number(rows[0].count)
  }

  /**
   * Deletes due rows batch by batch, up to the run's cap. The inner select
   * locks the rows, so the condition holds at the moment they go; a row
   * somebody else is writing is skipped and waits for the next run. An
   * `array(...)`, not `in (...)`: Postgres may run the latter more than once
   * and then the limit does not hold.
   */
  async purge(table: ExpiredKind, run: PurgeRun, whole = NOTHING_WHOLE): Promise<number> {
    const { sql, bindings } = CONDITIONS[table](run.now, whole)
    let deleted = 0
    while (deleted < run.limits.rowsPerRun && !run.outOfTime) {
      const size = Math.min(run.limits.rowsPerBatch, run.limits.rowsPerRun - deleted)
      const { rowCount } = await db.rawQuery<{ rowCount: number }>(
        `delete from ${table} where id = any(array(
           select id from ${table} where ${sql} limit ? for update skip locked
         ))`,
        [...bindings, size]
      )
      deleted += rowCount
      if (rowCount < size) break
    }
    return deleted
  }
}
