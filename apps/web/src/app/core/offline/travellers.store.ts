import { Injectable, inject } from '@angular/core'
import type { SyncOp, Traveller } from '@monkitrips/shared'
import { v7 as uuidv7 } from 'uuid'
import { CLOCK } from './clock'
import type { MonkiTripsDb } from './db'
import type { OutboxMutation } from './mutation'
import { OFFLINE_DB } from './offline-db'
import { OutboxStore } from './outbox.store'
import type { TravellerRecord } from './records'
import { SyncService } from './sync.service'
import { toTravellerRecord } from './traveller-record'

/** Outbox kinds of a traveller change. */
export const TRAVELLER_UPSERT = 'traveller.upsert'
export const TRAVELLER_DELETE = 'traveller.delete'

/** Fields of a traveller a device may change. */
export type TravellerChanges = Partial<Pick<Traveller, 'displayName' | 'userId' | 'position'>>

/**
 * The payload of a traveller outbox entry: a `/sync/push` mutation minus
 * `mutationId` and `tripId`, which the entry itself carries.
 */
export interface TravellerMutationPayload extends OutboxMutation {
  entity: 'traveller'
  changes: TravellerChanges
}

/**
 * Travellers on the device: the server's rows refilled from a snapshot or
 * a pull, plus local additions, renames and removals written through the
 * outbox and sent at once when online (`syncState: 'pending'` until the
 * server answers). A traveller
 * without an account (`userId` null) is a person the app does not know:
 * a child, a friend without the app.
 */
@Injectable({ providedIn: 'root' })
export class TravellersStore {
  private readonly database = inject(OFFLINE_DB)
  private readonly outbox = inject(OutboxStore)
  private readonly clock = inject(CLOCK)
  private readonly sync = inject(SyncService)

  /**
   * The server's live travellers of a trip replace the device's, except
   * rows whose change still sits in the outbox: a pending rename keeps its
   * local name, a pending removal stays removed, a pending addition stays.
   */
  async refill(tripId: string, travellers: Traveller[]): Promise<void> {
    const db = await this.database
    await db.transaction('rw', db.travellers, db.outbox, async () => {
      const unsent = new Set(
        (await db.outbox.filter((entry) => entry.tripId === tripId).toArray())
          .filter((entry) => entry.kind === TRAVELLER_UPSERT || entry.kind === TRAVELLER_DELETE)
          .map((entry) => (entry.payload as TravellerMutationPayload).id)
      )
      const serverIds = new Set(travellers.map((traveller) => traveller.id))
      const stale = (await db.travellers.where('tripId').equals(tripId).primaryKeys()).filter(
        (id) => !serverIds.has(id) && !unsent.has(id)
      )
      await db.travellers.bulkDelete(stale)
      await db.travellers.bulkPut(
        travellers.filter((traveller) => !unsent.has(traveller.id)).map(toTravellerRecord)
      )
    })
  }

  /** Adds a person without an account at the end of the list. */
  add(tripId: string, displayName: string): Promise<TravellerRecord> {
    return this.write(async (db) => {
      const siblings = await db.travellers.where('tripId').equals(tripId).toArray()
      const position = siblings.reduce((max, row) => Math.max(max, row.position), -1) + 1
      const changedAt = this.clock()
      const record: TravellerRecord = {
        id: uuidv7(),
        tripId,
        displayName,
        userId: null,
        position,
        updatedAt: changedAt,
        syncState: 'pending',
      }
      await db.travellers.put(record)
      const changes = { displayName, userId: null, position }
      await this.queue(db, tripId, 'upsert', record.id, changes, changedAt)
      return record
    })
  }

  async rename(id: string, displayName: string): Promise<void> {
    await this.write(async (db) => {
      const record = await db.travellers.get(id)
      if (!record) {
        throw new Error(`Traveller not found on this device: ${id}`)
      }
      const changedAt = this.clock()
      await db.travellers.put({
        ...record,
        displayName,
        updatedAt: changedAt,
        syncState: 'pending',
      })
      await this.queue(db, record.tripId, 'upsert', id, { displayName }, changedAt, record)
    })
  }

  async remove(id: string): Promise<void> {
    await this.write(async (db) => {
      const record = await db.travellers.get(id)
      if (!record) {
        return
      }
      await db.travellers.delete(id)
      await this.queue(db, record.tripId, 'delete', id, {}, this.clock())
    })
  }

  /** The row and its outbox entry land together or not at all; then it is sent. */
  private async write<T>(change: (db: MonkiTripsDb) => Promise<T>): Promise<T> {
    const db = await this.database
    const result = await db.transaction('rw', [db.travellers, db.outbox], () => change(db))
    this.sync.requestPush()
    return result
  }

  private async queue(
    db: MonkiTripsDb,
    tripId: string,
    op: SyncOp,
    id: string,
    changes: TravellerChanges,
    changedAt: string,
    before?: TravellerRecord
  ): Promise<void> {
    const payload: TravellerMutationPayload = { entity: 'traveller', op, id, changes, changedAt }
    await this.outbox.enqueueEdit(db, tripId, payload, before)
  }
}
