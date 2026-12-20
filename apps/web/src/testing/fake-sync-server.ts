import { ENTITY_TABLES } from '../app/core/offline/entity-tables'
import { outboxMutation } from '../app/core/offline/mutation'
import type { OutboxRecord, SyncChange, SyncTable } from '../app/core/offline/records'
import type { SyncApi, SyncPullResult, SyncPushResult } from '../app/core/offline/sync-api'

interface StampedRow {
  table: SyncTable
  row: { id: string }
  deleted: boolean
  stamp: number
}

/**
 * A sync server that keeps its rows, for the specs about what a pull brings
 * and what it leaves out. Like `GET /sync/pull`: a row is delivered once, as
 * it is now, in the order of its last change; with a cursor that is every
 * change after it, tombstones included; without one, the live rows only, and
 * the cursor of the last page is already past the tombstones it left out.
 */
export class FakeSyncServer implements SyncApi {
  /** The cursor of every pull asked, in order (null: from scratch). */
  readonly pulls: (string | null)[] = []
  /** Rows per page. */
  pageSize = 500
  /** Runs before a pull is answered: a partner's change, a lost connection. */
  beforePull: (cursor: string | null) => void | Promise<void> = () => undefined
  private readonly rows = new Map<string, StampedRow>()
  private readonly applied = new Set<string>()
  private lostAnswers = 0
  private stamp = 0

  /** A change made by someone else. */
  put(change: SyncChange): void {
    this.stamp += 1
    this.rows.set(`${change.table}:${change.row.id}`, {
      table: change.table,
      row: change.row,
      deleted: change.deleted === true,
      stamp: this.stamp,
    })
  }

  remove(table: SyncTable, id: string): void {
    this.put({ table, row: { id }, deleted: true } as SyncChange)
  }

  /** The next push is applied, but its answer never arrives. */
  loseNextAnswer(): void {
    this.lostAnswers += 1
  }

  async pull(cursor: string | null): Promise<SyncPullResult> {
    this.pulls.push(cursor)
    await this.beforePull(cursor)
    const after = cursor === null ? 0 : Number(cursor)
    const due = [...this.rows.values()]
      .filter((row) => row.stamp > after && !(cursor === null && row.deleted))
      .sort((a, b) => a.stamp - b.stamp)
    const page = due.slice(0, this.pageSize)
    const hasMore = due.length > page.length
    return {
      cursor: String(hasMore ? page.at(-1)!.stamp : this.stamp),
      hasMore,
      changes: page.map(
        ({ table, row, deleted }) =>
          (deleted ? { table, row: { id: row.id }, deleted } : { table, row }) as SyncChange
      ),
    }
  }

  async push(entries: OutboxRecord[]): Promise<SyncPushResult> {
    const result: SyncPushResult = { accepted: [], rejected: [], conflicts: [] }
    for (const entry of entries) {
      const mutation = outboxMutation(entry)!
      const table = ENTITY_TABLES[mutation.entity]!
      result.accepted.push(entry.id)
      if (this.applied.has(entry.id)) {
        ;(result.duplicates ??= []).push(entry.id)
        continue
      }
      this.applied.add(entry.id)
      const row = { ...this.rows.get(`${table}:${mutation.id}`)?.row, ...mutation.changes }
      this.put({
        table,
        row: { ...row, id: mutation.id },
        deleted: mutation.op === 'delete',
      } as never)
    }
    if (this.lostAnswers > 0) {
      this.lostAnswers -= 1
      throw new TypeError('Failed to fetch')
    }
    return result
  }
}
