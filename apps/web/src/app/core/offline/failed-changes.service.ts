import { Injectable, inject } from '@angular/core'
import type { TripContentSnapshot, TripSnapshot } from '@monkitrips/shared'
import { retriedChange, sameValue } from '../../domain/retried-change'
import { TRIPS_API } from '../api/trips-api'
import { serverChangeTables } from './apply-server-change'
import { cacheSnapshot } from './cache-snapshot'
import { CLOCK } from './clock'
import type { MonkiTripsDb } from './db'
import { deriveEventInstants, deriveSegmentInstants } from './derive-local-row'
import { ENTITY_TABLES } from './entity-tables'
import { META_CURSOR } from './meta.store'
import { outboxMutation, type OutboxMutation } from './mutation'
import { OFFLINE_DB } from './offline-db'
import { OutboxStore, fifo } from './outbox.store'
import type { EventRecord, OutboxRecord, SegmentRecord, SyncRowMap, SyncTable } from './records'
import { settleSyncState } from './settle-sync-state'
import { SyncService } from './sync.service'
import { readWireField, writeWireFields } from './wire-fields'

/** How often a discard asks for the trip again when a pull lands in between. */
const SNAPSHOT_ATTEMPTS = 3

type DeviceRow = SyncRowMap[SyncTable]

/** An outbox entry with the mutation it carries. */
interface Change {
  entry: OutboxRecord
  mutation: OutboxMutation
}

/**
 * What a person decides about a change the server refused, for the
 * "Pending" sheet. Both decisions run in one transaction each, so a sync
 * running meanwhile sees either the failed entry or the outcome.
 */
@Injectable({ providedIn: 'root' })
export class FailedChangesService {
  private readonly database = inject(OFFLINE_DB)
  private readonly outbox = inject(OutboxStore)
  private readonly sync = inject(SyncService)
  private readonly trips = inject(TRIPS_API)
  private readonly clock = inject(CLOCK)

  /**
   * Sends the change again with the values the device shows now, at once
   * when online, when the connection returns otherwise. The entry keeps
   * its `mutationId`: the server stores no rejection, so it evaluates the
   * same id anew. A no-op when the entry was settled elsewhere meanwhile.
   */
  async retry(id: string): Promise<void> {
    const db = await this.database
    await db.transaction('rw', serverChangeTables(db), async () => {
      const entry = await failedEntry(db, id)
      if (!entry) {
        return
      }
      const mutation = outboxMutation(entry)
      await this.outbox.retryIn(
        db,
        id,
        mutation ? await this.current(db, { entry, mutation }) : undefined
      )
      await settleSyncState(db, entry)
    })
    this.sync.requestSync()
  }

  /**
   * Drops the change and brings the row back to the server's version, read
   * from the trip's snapshot: a refused edit shows the server's values, a
   * refused delete shows the row again, and a row the server never had
   * leaves the device with what hung from it. Other changes still in the
   * outbox keep their fields. Rejects, with nothing changed, when the
   * server does not answer.
   */
  async discard(id: string): Promise<void> {
    const db = await this.database
    const entry = await failedEntry(db, id)
    if (!entry) {
      return
    }
    if (!tableOf(entry)) {
      await this.outbox.discard(id)
      return
    }
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
      const cursor = await cursorOf(db)
      const snapshot = await this.trips.snapshot(entry.tripId)
      const done = await db.transaction('rw', [...serverChangeTables(db), db.meta], async () => {
        // A pull landed since the snapshot was asked for: it may hold newer rows, ask again.
        if ((await cursorOf(db)) !== cursor) {
          return false
        }
        await this.revert(db, id, snapshot)
        return true
      })
      if (done) {
        this.sync.requestSync()
        return
      }
    }
    throw new Error('The trip kept changing while its snapshot was read')
  }

  /** The mutation as the device's row reads now. */
  private async current(db: MonkiTripsDb, change: Change): Promise<OutboxMutation> {
    const { mutation } = change
    const table = ENTITY_TABLES[mutation.entity]
    const row = table && ((await db.table(table).get(mutation.id)) as DeviceRow | undefined)
    // Without `syncState` the row is the server's, not what the person typed: the original goes again.
    if (!table || !row?.syncState || mutation.op === 'delete') {
      return mutation
    }
    const values: Record<string, unknown> = {}
    for (const field of Object.keys(mutation.changes)) {
      values[field] =
        field === 'shares' ? await newerSplit(db, mutation) : readWireField(table, row, field)
    }
    return { ...mutation, ...retriedChange(mutation, values, await this.editedAt(db, change)) }
  }

  /**
   * When the values the device shows were typed: with the newest change of
   * the same fields still in the outbox (which would otherwise arrive after
   * this one and lose to it), else now.
   */
  private async editedAt(db: MonkiTripsDb, { entry, mutation }: Change): Promise<string> {
    const later = (await changesOf(db, mutation)).filter(
      (other) =>
        other.entry.id !== entry.id &&
        other.mutation.changedAt > mutation.changedAt &&
        Object.keys(mutation.changes).some((field) => field in other.mutation.changes)
    )
    return (
      later
        .map((other) => other.mutation.changedAt)
        .sort()
        .at(-1) ?? this.clock()
    )
  }

  private async revert(db: MonkiTripsDb, id: string, snapshot: TripSnapshot | null): Promise<void> {
    const entry = await failedEntry(db, id)
    const mutation = entry && outboxMutation(entry)
    const table = mutation && ENTITY_TABLES[mutation.entity]
    if (!entry || !mutation || !table) {
      return
    }
    await this.outbox.discardIn(db, id)
    if (!snapshot) {
      // Not our trip any more: the next pull takes it off the device.
      return
    }
    const others = await changesOf(db, mutation)
    const before = (await db.table(table).get(mutation.id)) as DeviceRow | undefined
    if (before && mutation.op === 'upsert') {
      await db.table(table).put(handOver(table, before, mutation, others))
    }
    if (hasRow(snapshot, mutation)) {
      await dropOptimisticChildren(db, mutation, others)
    } else if (!others.some((other) => staysWithoutServerRow(other, entry))) {
      await removeRow(db, table, mutation, others)
    }
    // After a removal too: a refused leg had moved the start and end of its event.
    await cacheSnapshot(db, this.outbox, snapshot)
    await replay(db, table, mutation.id, before ? [] : others)
    await settleSyncState(db, entry)
  }
}

async function failedEntry(db: MonkiTripsDb, id: string): Promise<OutboxRecord | undefined> {
  const entry = await db.outbox.get(id)
  return entry?.state === 'failed' ? entry : undefined
}

function tableOf(entry: OutboxRecord): SyncTable | undefined {
  const mutation = outboxMutation(entry)
  return mutation ? ENTITY_TABLES[mutation.entity] : undefined
}

async function cursorOf(db: MonkiTripsDb): Promise<unknown> {
  return (await db.meta.get(META_CURSOR))?.value
}

/** The outbox's changes of one row, oldest first. */
async function changesOf(
  db: MonkiTripsDb,
  row: Pick<OutboxMutation, 'entity' | 'id'>
): Promise<Change[]> {
  return fifo(await db.outbox.toArray()).flatMap((entry) => {
    const mutation = outboxMutation(entry)
    return mutation?.entity === row.entity && mutation.id === row.id ? [{ entry, mutation }] : []
  })
}

/**
 * The device's split of an expense, in its wire shape, when it was written
 * after the refused change. An older one is the server's, which took the
 * refused split's place on the device: undefined, so the refused one goes.
 */
async function newerSplit(db: MonkiTripsDb, mutation: OutboxMutation): Promise<unknown> {
  const shares = await db.expenseShares.where('expenseId').equals(mutation.id).toArray()
  if (!shares.some((share) => share.updatedAt > mutation.changedAt)) {
    return undefined
  }
  return shares.map(({ id, travellerId, shareMinor }) => ({ id, travellerId, shareMinor }))
}

/**
 * Takes the discarded values off a row another change still holds: a
 * field both carry goes to what the last remaining change says, unless the
 * row already shows something else (a later edit the server accepted).
 */
function handOver<T extends SyncTable>(
  table: T,
  row: SyncRowMap[T],
  discarded: OutboxMutation,
  others: readonly Change[]
): SyncRowMap[T] {
  const changes: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(discarded.changes)) {
    const holder = others.filter((other) => field in other.mutation.changes).at(-1)
    if (holder && sameValue(readWireField(table, row, field), value)) {
      changes[field] = holder.mutation.changes[field]
    }
  }
  return derived(table, writeWireFields(table, row, changes))
}

/** Puts the changes of a row that was not on the device back on the server's version of it. */
async function replay(
  db: MonkiTripsDb,
  table: SyncTable,
  id: string,
  changes: readonly Change[]
): Promise<void> {
  let row = (await db.table(table).get(id)) as DeviceRow | undefined
  if (!row || changes.length === 0) {
    return
  }
  for (const { mutation } of changes) {
    row = writeWireFields(table, row, mutation.changes)
  }
  await db.table(table).put(derived(table, row))
}

/** The instants the device derives from the local times of an event or a leg. */
function derived<T extends SyncTable>(table: T, row: SyncRowMap[T]): SyncRowMap[T] {
  if (table === 'events') {
    return { ...row, ...deriveEventInstants(row as EventRecord) }
  }
  if (table === 'segments') {
    return { ...row, ...deriveSegmentInstants(row as SegmentRecord) }
  }
  return row
}

/** Whether the server holds the row a mutation is about (tombstones are not in a snapshot). */
function hasRow(snapshot: TripSnapshot, { entity, id }: OutboxMutation): boolean {
  const content: Partial<TripContentSnapshot> = snapshot
  const rows: Record<OutboxMutation['entity'], readonly { id: string }[] | undefined> = {
    trip: [snapshot.trip],
    traveller: snapshot.travellers,
    stop: content.stops,
    event: content.events,
    segment: content.segments,
    seat: content.seats,
    document: content.documents,
    task: content.tasks,
    budget_category: content.budgetCategories,
    expense: content.expenses,
    expense_share: content.expenseShares,
    emergency: content.emergency ? [{ id: content.emergency.tripId }] : [],
  }
  return rows[entity]?.some((row) => row.id === id) ?? false
}

/**
 * A row the server does not have stays on the device while a change that
 * may still create it waits: an older one (the refused create itself, when
 * a later edit is the one discarded) or one on its way.
 */
function staysWithoutServerRow(other: Change, discarded: OutboxRecord): boolean {
  return other.entry.state !== 'failed' || fifo([other.entry, discarded])[0]?.id === other.entry.id
}

/**
 * What the device made up for the discarded change and the server's
 * snapshot will not overwrite: the split of an expense, the print task of
 * a document. Kept while another change of the row holds them.
 */
async function dropOptimisticChildren(
  db: MonkiTripsDb,
  mutation: OutboxMutation,
  others: readonly Change[]
): Promise<void> {
  const held = (field: string) =>
    others.some((other) => other.mutation.op === 'delete' || field in other.mutation.changes)
  if (mutation.entity === 'expense' && !held('shares')) {
    await db.expenseShares.where('expenseId').equals(mutation.id).delete()
  }
  if (mutation.entity === 'document' && !held('tags')) {
    await dropPrintTasks(db, mutation)
  }
}

async function dropPrintTasks(db: MonkiTripsDb, { id }: OutboxMutation): Promise<void> {
  await db.tasks
    .filter(
      (task) =>
        task.origin === 'document' && task.sourceDocumentId === id && task.syncState === 'pending'
    )
    .delete()
}

/**
 * Takes a row the server does not have off the device, with the rows that
 * hang from it and the refused changes of all of them: without their
 * parent the server can only refuse those again. One on its way stays in
 * the outbox until its own answer.
 */
async function removeRow(
  db: MonkiTripsDb,
  table: SyncTable,
  mutation: OutboxMutation,
  others: readonly Change[]
): Promise<void> {
  const { id } = mutation
  const orphans = [...others]
  const removeChildren = async (entity: 'segment' | 'seat', ids: string[]) => {
    await db.table(ENTITY_TABLES[entity]!).bulkDelete(ids)
    for (const child of ids) {
      orphans.push(...(await changesOf(db, { entity, id: child })))
    }
  }
  if (mutation.entity === 'event') {
    const legs = await db.segments.where('eventId').equals(id).primaryKeys()
    await removeChildren('seat', await db.seats.where('segmentId').anyOf(legs).primaryKeys())
    await removeChildren('segment', legs)
  } else if (mutation.entity === 'segment') {
    await removeChildren('seat', await db.seats.where('segmentId').equals(id).primaryKeys())
  } else if (mutation.entity === 'expense') {
    await db.expenseShares.where('expenseId').equals(id).delete()
  } else if (mutation.entity === 'document') {
    await dropPrintTasks(db, mutation)
  }
  await db.table(table).delete(id)
  await db.outbox.bulkDelete(
    orphans.filter(({ entry }) => entry.state === 'failed').map(({ entry }) => entry.id)
  )
}
