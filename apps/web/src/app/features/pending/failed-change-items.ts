import type { SyncOp, SyncPushEntity } from '@monkitrips/shared'
import type { MonkiTripsDb } from '../../core/offline/db'
import { ENTITY_TABLES } from '../../core/offline/entity-tables'
import { outboxMutation, type OutboxMutation } from '../../core/offline/mutation'
import { fifo } from '../../core/offline/outbox.store'
import type { OutboxRecord } from '../../core/offline/records'
import { failedChangeLink } from '../../domain/failed-change-link'
import { failedChangeName, type FailedChangeName } from '../../domain/failed-change-name'

/** One refused change as the "Pending" sheet lists it. */
export interface FailedChangeItem {
  id: string
  /** Null for an entry the sync client cannot read (an older version's). */
  entity: SyncPushEntity | null
  op: SyncOp | null
  /** What the row is called, when the device has it. */
  name: FailedChangeName | null
  tripName: string | null
  /** The server's message; null when it gave none. */
  message: string | null
  /** The screen that shows the row; null when the row is not on the device. */
  link: string[] | null
}

/** Every refused change on the device, oldest first, read for a live query. */
export async function failedChangeItems(db: MonkiTripsDb): Promise<FailedChangeItem[]> {
  const entries = fifo(await db.outbox.where('state').equals('failed').toArray())
  return Promise.all(entries.map((entry) => describe(db, entry)))
}

async function describe(db: MonkiTripsDb, entry: OutboxRecord): Promise<FailedChangeItem> {
  const mutation = outboxMutation(entry)
  const table = mutation && ENTITY_TABLES[mutation.entity]
  const row =
    mutation && table
      ? ((await db.table(table).get(mutation.id)) as Record<string, unknown> | undefined)
      : undefined
  const trip = await db.trips.get(entry.tripId)
  return {
    id: entry.id,
    entity: mutation?.entity ?? null,
    op: mutation?.op ?? null,
    name: mutation ? failedChangeName(mutation.entity, row) : null,
    tripName: mutation?.entity === 'trip' ? null : (trip?.name ?? null),
    message: entry.error,
    link:
      mutation && row && mutation.op !== 'delete'
        ? failedChangeLink({
            tripId: entry.tripId,
            entity: mutation.entity,
            id: mutation.id,
            eventId: await eventOf(db, mutation, row),
            templateItemKey: row['templateItemKey'] as string | null | undefined,
          })
        : null,
  }
}

/** The event a leg belongs to, or the leg of a seat. */
async function eventOf(
  db: MonkiTripsDb,
  mutation: OutboxMutation,
  row: Record<string, unknown>
): Promise<string | null> {
  if (mutation.entity === 'segment') {
    return String(row['eventId'])
  }
  if (mutation.entity === 'seat') {
    return (await db.segments.get(String(row['segmentId'])))?.eventId ?? null
  }
  return null
}
