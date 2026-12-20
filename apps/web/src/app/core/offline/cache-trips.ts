import { applyServerChange, serverChangeTables } from './apply-server-change'
import type { MonkiTripsDb } from './db'
import type { OutboxStore } from './outbox.store'
import type { TripRecord } from './records'

/**
 * Writes trip rows the server just answered, in one transaction (or inside
 * the caller's on `serverChangeTables`). A trip with a change still in the
 * outbox, on its way or refused, keeps those fields.
 */
export async function cacheTrips(
  db: MonkiTripsDb,
  outbox: OutboxStore,
  trips: readonly TripRecord[]
): Promise<void> {
  await db.transaction('rw', serverChangeTables(db), async () => {
    const unsettled = await outbox.unsettledByRow(db)
    for (const row of trips) {
      await applyServerChange(db, { table: 'trips', row }, unsettled)
    }
  })
}
