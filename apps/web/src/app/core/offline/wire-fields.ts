import type { EmergencyInfoContent } from '@monkitrips/shared'
import type { EmergencyRecord, SyncRowMap, SyncTable, TripRecord } from './records'
import { applyTripChanges } from './trip-record'

/**
 * A mutation names its fields as the wire does; the device's row keeps most
 * of them under the same name. The exceptions live here: a trip's dates
 * and the sections of the emergency information. An expense's `shares` is
 * no field of its row: those live in their own table.
 */
const TRIP_FIELDS: Record<string, keyof TripRecord> = { startsOn: 'startDate', endsOn: 'endDate' }

/** The device's value of one wire field; undefined when the row does not hold it. Pure. */
export function readWireField<T extends SyncTable>(
  table: T,
  row: SyncRowMap[T],
  field: string
): unknown {
  if (table === 'emergency') {
    // An empty section is absent on the device and null on the wire.
    return (row as EmergencyRecord).content[field as keyof EmergencyInfoContent] ?? null
  }
  const name = table === 'trips' ? (TRIP_FIELDS[field] ?? field) : field
  return (row as unknown as Record<string, unknown>)[name]
}

/** The row with these wire fields written on it. Pure. */
export function writeWireFields<T extends SyncTable>(
  table: T,
  row: SyncRowMap[T],
  changes: Readonly<Record<string, unknown>>
): SyncRowMap[T] {
  if (table === 'trips') {
    const trip = row as TripRecord
    return applyTripChanges(trip, changes, trip.updatedAt) as SyncRowMap[T]
  }
  if (table === 'emergency') {
    const content: Record<string, unknown> = { ...(row as EmergencyRecord).content }
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) {
        delete content[key]
      } else {
        content[key] = value
      }
    }
    return { ...row, content } as SyncRowMap[T]
  }
  const { shares, ...fields } = changes
  void shares
  return { ...row, ...fields }
}
