import { sameWireValue } from '../../domain/same-wire-value'
import type { MonkiTripsDb } from './db'
import { deriveEventInstants, deriveSegmentInstants, withLocalBase } from './derive-local-row'
import type { UnsettledRow, UnsettledRows } from './outbox.store'
import type {
  EventRecord,
  ExpenseRecord,
  ExpenseShareRecord,
  SegmentRecord,
  SyncRowMap,
  SyncTable,
} from './records'
import { readWireField, writeWireFields } from './wire-fields'

/**
 * The outbox, not the row, says what the person typed and the server has
 * not taken: a row may have been overwritten with the server's values (an
 * earlier version of the app did) or cleared (an expired cursor). Here
 * those values go back on the rows.
 */

/** The start and end of an event with legs are its legs', on the device and on the server. */
export const LEG_TIMES = ['startsLocal', 'startTz', 'endsLocal', 'endTz'] as const

/** The fields an instant or a base amount is derived from. */
const SOURCES: Partial<Record<SyncTable, readonly string[]>> = {
  events: LEG_TIMES,
  segments: ['departsLocal', 'departsTz', 'arrivesLocal', 'arrivesTz'],
  expenses: ['amountMinor', 'currency', 'fxRate'],
}

/**
 * What of `mine` stands over a server row last written at `updatedAt`.
 * Earlier versions left a refused change as it was when the person fixed it
 * and the server took the fix, so a field of one is dropped when the row is
 * newer than it: the row may hold that fix. The row does not say which of
 * its fields is newer, but a change refused by this version loses the
 * fields settled after it, so what it holds always stands. Either way the
 * entry stays in the outbox, and a retry sends its value.
 */
export function standing(mine: UnsettledRow, updatedAt: string): UnsettledRow {
  const settled = [...mine.doubted]
    .filter(([, changedAt]) => Date.parse(updatedAt) > Date.parse(changedAt))
    .map(([field]) => field)
  if (settled.length === 0) {
    return mine
  }
  return {
    ...mine,
    fields: new Set([...mine.fields].filter((field) => !settled.includes(field))),
    changes: Object.fromEntries(
      Object.entries(mine.changes).filter(([field]) => !settled.includes(field))
    ),
  }
}

/** Whether the device holds legs of this event. */
export async function hasLegs(db: MonkiTripsDb, eventId: string): Promise<boolean> {
  return (await db.segments.where('eventId').equals(eventId).count()) > 0
}

/**
 * `row` with the values the outbox holds for it, and what the device
 * derives from them; the very same object when it already shows them all.
 */
export async function withOutboxValues<T extends SyncTable>(
  db: MonkiTripsDb,
  table: T,
  row: SyncRowMap[T],
  changes: UnsettledRow['changes']
): Promise<SyncRowMap[T]> {
  const legs = table === 'events' && (await hasLegs(db, row.id)) ? LEG_TIMES : []
  const answered = table === 'expenses' && rateAnswered(row as ExpenseRecord, changes)
  const missing = Object.entries(changes).filter(
    ([field, value]) =>
      field !== 'shares' &&
      !(legs as readonly string[]).includes(field) &&
      !(answered && field.startsWith('fxRate')) &&
      !(answered && field === 'fxSource') &&
      !sameWireValue(readWireField(table, row, field), value)
  )
  if (missing.length === 0) {
    return row
  }
  const next = writeWireFields(table, row, Object.fromEntries(missing))
  return missing.some(([field]) => SOURCES[table]?.includes(field))
    ? derived(db, table, next)
    : next
}

/** An empty rate asks for the day's: one nobody typed, for the same currency and day, is the answer. */
function rateAnswered(row: ExpenseRecord, changes: UnsettledRow['changes']): boolean {
  return (
    changes['fxRate'] === null &&
    row.fxSource !== 'manual' &&
    (changes['currency'] ?? row.currency) === row.currency &&
    (changes['spentOn'] ?? row.spentOn) === row.spentOn
  )
}

async function derived<T extends SyncTable>(
  db: MonkiTripsDb,
  table: T,
  row: SyncRowMap[T]
): Promise<SyncRowMap[T]> {
  if (table === 'events') {
    return { ...row, ...deriveEventInstants(row as EventRecord) }
  }
  if (table === 'segments') {
    return { ...row, ...deriveSegmentInstants(row as SegmentRecord) }
  }
  const expense = row as ExpenseRecord
  const trip = await db.trips.get(expense.tripId)
  return (
    trip ? withLocalBase(expense, trip.baseCurrency) : { ...expense, baseAmountMinor: null }
  ) as SyncRowMap[T]
}

/** Puts the values of the outbox back on one row of the device, its split included. */
export async function restoreRow(
  db: MonkiTripsDb,
  table: SyncTable,
  id: string,
  mine: UnsettledRow | undefined
): Promise<void> {
  const row = (await db.table(table).get(id)) as SyncRowMap[SyncTable] | undefined
  if (!row || !mine || mine.fields.has('*')) {
    return
  }
  const next = await withOutboxValues(db, table, row, mine.changes)
  if (next !== row || next.syncState !== mine.syncState) {
    await db.table(table).put({ ...next, syncState: mine.syncState })
  }
  if (table === 'expenses') {
    await restoreSplit(db, next as ExpenseRecord, mine)
  }
}

/**
 * Every row the outbox still changes, for the boot: rows an earlier version
 * overwrote come back, except where the server's may be the newer word.
 */
export async function restoreRows(db: MonkiTripsDb, unsettled: UnsettledRows): Promise<void> {
  for (const mine of unsettled.values()) {
    const row =
      mine.table && ((await db.table(mine.table).get(mine.id)) as SyncRowMap[SyncTable] | undefined)
    if (mine.table && row) {
      await restoreRow(db, mine.table, mine.id, standing(mine, row.updatedAt))
    }
  }
}

/** The split the outbox holds for an expense takes the place of the device's when they differ. */
export async function restoreSplit(
  db: MonkiTripsDb,
  expense: Pick<ExpenseRecord, 'id' | 'tripId' | 'updatedAt'>,
  mine: UnsettledRow
): Promise<void> {
  const split = mine.changes['shares']
  if (!Array.isArray(split)) {
    return
  }
  const wanted = split as Pick<ExpenseShareRecord, 'id' | 'travellerId' | 'shareMinor'>[]
  const stored = await db.expenseShares.where('expenseId').equals(expense.id).toArray()
  const same =
    stored.length === wanted.length &&
    wanted.every((share) =>
      stored.some(
        (row) =>
          row.id === share.id &&
          row.travellerId === share.travellerId &&
          row.shareMinor === share.shareMinor
      )
    )
  if (same) {
    return
  }
  await db.expenseShares.bulkDelete(stored.map((share) => share.id))
  await db.expenseShares.bulkPut(
    wanted.map(({ id, travellerId, shareMinor }) => ({
      id,
      travellerId,
      shareMinor,
      tripId: expense.tripId,
      expenseId: expense.id,
      updatedAt: expense.updatedAt,
      syncState: 'pending' as const,
    }))
  )
}
