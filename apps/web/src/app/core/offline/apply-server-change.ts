import type { Table } from 'dexie'
import type { MonkiTripsDb } from './db'
import { rowKey, type UnsettledRows } from './outbox.store'
import { restoreSplit, standing, withOutboxValues } from './outbox-values'
import { mergePendingRow } from './pending-merge'
import { SYNC_TABLES, type SyncChange } from './records'

/** What a transaction that applies server changes needs: every synced table and the outbox. */
export function serverChangeTables(db: MonkiTripsDb): Table[] {
  return [...SYNC_TABLES.map((table) => db.table(table)), db.outbox]
}

/**
 * Writes one server change to its table: an upsert, or a delete. A row the
 * device has changed and the server has not settled (`unsettled`: on its
 * way, or refused and waiting for the person) keeps those fields, as the
 * outbox holds them when the row itself does not, and is left alone while
 * its deletion is one of them. Runs inside the caller's
 * transaction on `serverChangeTables`.
 */
export async function applyServerChange(
  db: MonkiTripsDb,
  change: SyncChange,
  unsettled: UnsettledRows
): Promise<void> {
  if (await splitUnsettled(db, change, unsettled)) {
    return
  }
  const table = db.table(change.table)
  if (change.deleted) {
    await table.delete(change.row.id)
    return
  }
  const held = unsettled.get(rowKey(change.table, change.row.id))
  const mine = held && standing(held, change.row.updatedAt)
  if (mine?.fields.has('*')) {
    return
  }
  if (mine) {
    const row = (await table.get(change.row.id)) ?? change.row
    const local = await withOutboxValues(db, change.table, row, mine.changes)
    await table.put(mergePendingRow(change.table, local, change.row, mine.fields, mine.syncState))
    if (change.table === 'expenses') {
      await restoreSplit(db, change.row, mine)
    }
  } else {
    await table.put(change.row)
  }
  if (change.table === 'tasks' && change.row.origin === 'document' && change.row.sourceDocumentId) {
    await dropOptimisticPrintTasks(db, change.row.id, change.row.sourceDocumentId)
  }
}

/**
 * A server share of an expense whose own new split (`shares`) is still in
 * the outbox, or whose deletion is: the device keeps its split until the
 * server answers. The push replaces the split as a whole and the next pull
 * brings the server's version of every share it touched.
 */
async function splitUnsettled(
  db: MonkiTripsDb,
  change: SyncChange,
  unsettled: UnsettledRows
): Promise<boolean> {
  if (change.table !== 'expenseShares') {
    return false
  }
  const expenseId = change.deleted
    ? (await db.expenseShares.get(change.row.id))?.expenseId
    : change.row.expenseId
  const mine = expenseId && unsettled.get(rowKey('expenses', expenseId))
  if (!mine) {
    return false
  }
  const expense = await db.expenses.get(expenseId)
  const { fields } = expense ? standing(mine, expense.updatedAt) : mine
  return fields.has('shares') || fields.has('*')
}

/**
 * The server owns the one print task of a document: when its row arrives,
 * the optimistic copy the device made when the person tagged the document
 * (another id, never pushed) leaves.
 */
async function dropOptimisticPrintTasks(
  db: MonkiTripsDb,
  serverTaskId: string,
  documentId: string
): Promise<void> {
  await db.tasks
    .filter(
      (task) =>
        task.id !== serverTaskId &&
        task.origin === 'document' &&
        task.sourceDocumentId === documentId
    )
    .delete()
}
