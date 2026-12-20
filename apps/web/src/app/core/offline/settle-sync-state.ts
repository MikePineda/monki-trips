import type { MonkiTripsDb } from './db'
import { ENTITY_TABLES } from './entity-tables'
import { outboxMutation } from './mutation'
import type { OutboxRecord, SyncState } from './records'

/**
 * Marks the row an outbox entry touched with what the outbox still holds
 * for it: `failed` while the server refuses one of its changes, `pending`
 * while one is on its way, nothing otherwise. Read and written in one
 * transaction, so a retry or a discard happening meanwhile is never undone.
 */
export async function settleSyncState(
  db: MonkiTripsDb,
  entry: Pick<OutboxRecord, 'payload'>
): Promise<void> {
  const mutation = outboxMutation(entry)
  const tableName = mutation && ENTITY_TABLES[mutation.entity]
  if (!mutation || !tableName) {
    return
  }
  const table = db.table(tableName)
  await db.transaction('rw', [table, db.outbox], async () => {
    if (!(await table.get(mutation.id))) {
      return
    }
    const states = (await db.outbox.toArray())
      .filter((other) => {
        const change = outboxMutation(other)
        return change?.entity === mutation.entity && change.id === mutation.id
      })
      .map((other) => other.state)
    const syncState: SyncState | undefined = states.includes('failed')
      ? 'failed'
      : states.length > 0
        ? 'pending'
        : undefined
    await table.update(mutation.id, { syncState })
  })
}
