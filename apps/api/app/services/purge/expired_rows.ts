import db from '@adonisjs/lucid/services/db'
import { PUSH_FAILURE_LIMIT, pushIdleCutoff, syncMutationCutoff } from '#domain/data_retention'
import type { PurgeRun } from '#services/purge/purge_run'

/** Bookkeeping rows that are deleted in bulk: no files, nothing points at them. */
export type ExpiredKind = 'sync_mutations' | 'user_tokens' | 'push_subscriptions'

/** The condition each table's rows are due under, at `now`. */
const CONDITIONS: Record<ExpiredKind, (now: Date) => { sql: string; bindings: unknown[] }> = {
  sync_mutations: (now) => ({ sql: 'created_at < ?', bindings: [syncMutationCutoff(now)] }),
  user_tokens: (now) => ({ sql: '(used_at is not null or expires_at <= ?)', bindings: [now] }),
  push_subscriptions: (now) => ({
    sql: 'failures >= ? and coalesce(last_used_at, created_at) < ?',
    bindings: [PUSH_FAILURE_LIMIT, pushIdleCutoff(now)],
  }),
}

export class ExpiredRows {
  async count(table: ExpiredKind, now: Date): Promise<number> {
    const { sql, bindings } = CONDITIONS[table](now)
    const { rows } = await db.rawQuery<{ rows: { count: string }[] }>(
      `select count(*) as count from ${table} where ${sql}`,
      bindings
    )
    return Number(rows[0].count)
  }

  /**
   * Deletes due rows batch by batch, up to the run's cap. The inner select
   * locks the rows, so the condition holds at the moment they go; a row
   * somebody else is writing is skipped and waits for the next run.
   */
  async purge(table: ExpiredKind, run: PurgeRun): Promise<number> {
    const { sql, bindings } = CONDITIONS[table](run.now)
    let deleted = 0
    while (deleted < run.limits.rowsPerRun && !run.outOfTime) {
      const size = Math.min(run.limits.rowsPerBatch, run.limits.rowsPerRun - deleted)
      const { rowCount } = await db.rawQuery<{ rowCount: number }>(
        `delete from ${table} where id in (
           select id from ${table} where ${sql} limit ? for update skip locked
         )`,
        [...bindings, size]
      )
      deleted += rowCount
      if (rowCount < size) break
    }
    return deleted
  }
}
