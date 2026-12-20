import type {
  SyncChange as WireChange,
  TripContentSnapshot,
  TripSnapshot,
} from '@monkitrips/shared'
import { toDeviceChange } from '../api/real-sync-api'
import { applyServerChange, serverChangeTables } from './apply-server-change'
import type { MonkiTripsDb } from './db'
import type { OutboxStore } from './outbox.store'
import type { SyncChange } from './records'
import { toTripRecord } from './trip-record'

/**
 * Writes a trip as `GET /trips/:tripId/snapshot` answers it to the device,
 * in one transaction (or inside the caller's): the trip row and every live
 * content row. A row with a change still in the outbox, on its way or
 * refused, keeps those fields. Rows the snapshot does not name are left
 * alone: the pull owns what leaves the device.
 */
export async function cacheSnapshot(
  db: MonkiTripsDb,
  outbox: OutboxStore,
  snapshot: TripSnapshot
): Promise<void> {
  const changes = contentChanges(snapshot)
  await db.transaction('rw', serverChangeTables(db), async () => {
    const trip: SyncChange = {
      table: 'trips',
      row: toTripRecord(snapshot.trip, await db.trips.get(snapshot.trip.id)),
    }
    const unsettled = await outbox.unsettledByRow(db)
    for (const change of [trip, ...changes]) {
      await applyServerChange(db, change, unsettled)
    }
  })
}

/** The snapshot's live content as device rows; an older server may leave lists out. */
function contentChanges(snapshot: TripSnapshot): SyncChange[] {
  const content: Partial<TripContentSnapshot> = snapshot
  const changes: WireChange[] = [
    ...snapshot.members.map((row): WireChange => ({ entity: 'member', row })),
    ...snapshot.travellers.map((row): WireChange => ({ entity: 'traveller', row })),
    ...(content.stops ?? []).map((row): WireChange => ({ entity: 'stop', row })),
    ...(content.events ?? []).map((row): WireChange => ({ entity: 'event', row })),
    ...(content.segments ?? []).map((row): WireChange => ({ entity: 'segment', row })),
    ...(content.seats ?? []).map((row): WireChange => ({ entity: 'seat', row })),
    ...(content.documents ?? []).map((row): WireChange => ({ entity: 'document', row })),
    ...(content.tasks ?? []).map((row): WireChange => ({ entity: 'task', row })),
    ...(content.budgetCategories ?? []).map((row): WireChange => ({
      entity: 'budget_category',
      row,
    })),
    ...(content.expenses ?? []).map((row): WireChange => ({ entity: 'expense', row })),
    ...(content.expenseShares ?? []).map((row): WireChange => ({ entity: 'expense_share', row })),
    ...(content.emergency ? [{ entity: 'emergency', row: content.emergency } as const] : []),
    ...(content.phraseCards ?? []).map((row): WireChange => ({ entity: 'phrase_card', row })),
  ]
  return changes.flatMap(toDeviceChange).filter((change) => !change.deleted)
}
