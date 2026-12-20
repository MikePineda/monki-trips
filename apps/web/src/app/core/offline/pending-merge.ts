import type { SyncRowMap, SyncState, SyncTable } from './records'
import { readWireField, writeWireFields } from './wire-fields'

/** What the device derived from a field it keeps stays with that field. */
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
  for (const field of pendingFields) {
    for (const name of [field, ...(DERIVED[table]?.[field] ?? [])]) {
      const value = readWireField(table, local, name)
      if (value !== undefined) {
        kept[name] = value
      }
    }
  }
  return { ...writeWireFields(table, server, kept), syncState }
}
