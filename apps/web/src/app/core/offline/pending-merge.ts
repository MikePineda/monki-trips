import { sameWireValue } from '../../domain/same-wire-value'
import type { ExpenseRecord, SyncRowMap, SyncState, SyncTable } from './records'
import { readWireField, writeWireFields } from './wire-fields'

/** What the device derived from a field stays while that field is not the server's. */
const DERIVED: Partial<Record<SyncTable, Record<string, readonly string[]>>> = {
  events: {
    startsLocal: ['startsAt', 'startsOn'],
    startTz: ['startsAt', 'startsOn', 'endsAt'],
    endsLocal: ['endsAt'],
    endTz: ['endsAt'],
  },
  segments: {
    departsLocal: ['departsAt'],
    departsTz: ['departsAt'],
    arrivesLocal: ['arrivesAt'],
    arrivesTz: ['arrivesAt'],
  },
  expenses: {
    amountMinor: ['baseAmountMinor'],
    currency: ['baseAmountMinor'],
    fxRate: ['baseAmountMinor'],
  },
}

const RATE_FIELDS: ReadonlySet<string> = new Set(['fxRate', 'fxSource', 'fxRateDate'])

/**
 * The device leaves the rate empty for the server to look up: the one it
 * attached to this very amount, currency and day is the answer, not a
 * value the person's change still disputes.
 */
function answersRate(local: ExpenseRecord, server: ExpenseRecord): boolean {
  return (
    local.fxRate === null &&
    server.fxSource !== 'manual' &&
    local.amountMinor === server.amountMinor &&
    local.currency === server.currency &&
    local.spentOn === server.spentOn
  )
}

/**
 * A server row for one the device has changed and not settled yet: the
 * server's row wins everywhere except on the fields an outbox mutation
 * still carries, which keep the device's value. A change on its way will
 * reach the server or lose there, where the next pull settles it; a refused
 * one (`syncState: 'failed'`) keeps it until the person retries or discards.
 * For emergency information the fields are the top-level keys of `content`
 * (the server merges them per key as well). Pure.
 */
export function mergePendingRow<T extends SyncTable>(
  table: T,
  local: SyncRowMap[T],
  server: SyncRowMap[T],
  pendingFields: ReadonlySet<string>,
  syncState: SyncState = 'pending'
): SyncRowMap[T] {
  const kept: Record<string, unknown> = {}
  const rateArrived =
    table === 'expenses' && answersRate(local as ExpenseRecord, server as ExpenseRecord)
  for (const field of pendingFields) {
    if (rateArrived && RATE_FIELDS.has(field)) {
      continue
    }
    const settled = sameWireValue(
      readWireField(table, local, field),
      readWireField(table, server, field)
    )
    for (const name of [field, ...(settled ? [] : (DERIVED[table]?.[field] ?? []))]) {
      const value = readWireField(table, local, name)
      if (value !== undefined) {
        kept[name] = value
      }
    }
  }
  return { ...writeWireFields(table, server, kept), syncState }
}
