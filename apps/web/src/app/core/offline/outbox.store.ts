import { Injectable, Injector, inject } from '@angular/core'
import { v7 as uuidv7 } from 'uuid'
import { transition, type OutboxEvent } from '../../domain/outbox-transition'
import { backoffMs } from '../../domain/sync-backoff'
import { CLOCK } from './clock'
import { OFFLINE_DB } from './offline-db'
import type { MonkiTripsDb } from './db'
import { ENTITY_TABLES } from './entity-tables'
import { liveSignal } from './live'
import { mutationKind, outboxMutation, type OutboxMutation } from './mutation'
import { freeEntries, isAbandoned, isStuck, leaseEnd } from './outbox-queue'
import type { OutboxRecord, SyncState, SyncTable } from './records'

export interface OutboxEntryInput extends Pick<OutboxRecord, 'cascade'> {
  tripId: string
  kind: string
  payload: unknown
}

/** What the outbox still holds for one row: the fields it changes and how the row stands. */
export interface UnsettledRow {
  /** The row's device table, when its entity has one. */
  table: SyncTable | undefined
  id: string
  /** Wire field names; `*` when the row's deletion is in the outbox. */
  fields: ReadonlySet<string>
  /** What the person last typed in each of those fields. */
  changes: Readonly<Record<string, unknown>>
  /**
   * Of those, the fields only a change refused under an earlier version
   * holds, with its `changedAt`: the person may have fixed them since
   * without it being noted here (`standing` in outbox-values.ts).
   */
  doubted: ReadonlyMap<string, string>
  /** `failed` as soon as one of the row's changes was refused. */
  syncState: SyncState
}

export type UnsettledRows = ReadonlyMap<string, UnsettledRow>

/** A row across tables: a trip and its emergency information share their id. */
export function rowKey(table: SyncTable | undefined, id: string): string {
  return `${table}:${id}`
}

/**
 * The FIFO queue of local mutations waiting for the server. Every state
 * move goes through the domain state machine; a failed entry stays until
 * the user retries or discards it, it is never removed silently.
 */
@Injectable({ providedIn: 'root' })
export class OutboxStore {
  private readonly database = inject(OFFLINE_DB)
  private readonly clock = inject(CLOCK)
  private readonly injector = inject(Injector)

  /** Entries not yet accepted nor failed (`pending` or `syncing`). */
  readonly pendingCount = liveSignal(
    (db) => db.outbox.where('state').anyOf('pending', 'syncing').count(),
    0,
    { injector: this.injector }
  )

  readonly failedCount = liveSignal((db) => db.outbox.where('state').equals('failed').count(), 0, {
    injector: this.injector,
  })

  /**
   * When the first backoff of an entry nothing else holds back ends, or the
   * lease of one being sent; null when there is none (nothing waits, or it
   * may go already).
   */
  readonly nextRetryAt = liveSignal(
    async (db) => {
      const queue = await queued(db)
      const backoffs = freeEntries(queue).flatMap((entry) => entry.nextAttemptAt ?? [])
      const leases = queue.filter((entry) => entry.state === 'syncing').map(leaseEnd)
      return [...backoffs, ...leases].sort()[0] ?? null
    },
    null as string | null,
    { injector: this.injector }
  )

  /** Failed entries, oldest first, for the "Pending" sheet. */
  readonly failed = liveSignal(
    async (db) => fifo(await db.outbox.where('state').equals('failed').toArray()),
    [] as OutboxRecord[],
    { injector: this.injector }
  )

  /**
   * Every entry that has not reached the server (pending, syncing or
   * failed), counted now: for decisions taken on a click, where a live
   * signal may not have caught up yet.
   */
  async unsentCount(): Promise<number> {
    const db = await this.database
    return db.outbox.where('state').anyOf('pending', 'syncing', 'failed').count()
  }

  async enqueue(input: OutboxEntryInput): Promise<OutboxRecord> {
    const db = await this.database
    return this.enqueueIn(db, input)
  }

  /**
   * Adds an entry inside a transaction the caller already opened on
   * `outbox` (and the row's table), so the optimistic row and its mutation
   * land together or not at all.
   */
  enqueueIn(db: MonkiTripsDb, input: OutboxEntryInput): Promise<OutboxRecord> {
    return db.transaction('rw', db.outbox, async () => {
      const record: OutboxRecord = {
        id: uuidv7(),
        tripId: input.tripId,
        kind: input.kind,
        payload: input.payload,
        state: 'pending',
        attempts: 0,
        createdAt: await this.nextInLine(db),
        nextAttemptAt: null,
        error: null,
        supersedes: true,
        ...(input.cascade?.length ? { cascade: input.cascade } : {}),
      }
      await db.outbox.add(record)
      return record
    })
  }

  /**
   * Now, or just after the newest entry when the device's clock went back:
   * the deletion of a row must never sort before its creation.
   */
  private async nextInLine(db: MonkiTripsDb): Promise<string> {
    const now = this.clock()
    const newest = (await db.outbox.orderBy('createdAt').last())?.createdAt
    return newest !== undefined && newest > now
      ? new Date(Date.parse(newest) + 1).toISOString()
      : now
  }

  /**
   * Queues a sync mutation (inside the caller's transaction on `outbox`);
   * `cascade` names the rows a deletion takes along.
   */
  enqueueMutation(
    db: MonkiTripsDb,
    tripId: string,
    mutation: OutboxMutation,
    cascade?: string[]
  ): Promise<OutboxRecord> {
    return this.enqueueIn(db, { tripId, kind: mutationKind(mutation), payload: mutation, cascade })
  }

  /**
   * Queues an edit (inside the caller's transaction on `outbox`); `before`
   * is the row as it was, undefined for a new one. The mutation says the
   * server already had the row (`existing`) when it did: the row was
   * settled, or only edits that say so wait for it. Not while its creation
   * is in the outbox, nor for a row the device made up itself.
   */
  async enqueueEdit(
    db: MonkiTripsDb,
    tripId: string,
    mutation: OutboxMutation,
    before: { syncState?: SyncState } | undefined
  ): Promise<OutboxRecord> {
    const waiting = (await db.outbox.toArray())
      .map((entry) => outboxMutation(entry))
      .filter((other) => other?.entity === mutation.entity && other.id === mutation.id)
    const existing =
      waiting.length > 0
        ? waiting.every((other) => other?.existing === true)
        : before !== undefined && before.syncState === undefined
    return this.enqueueMutation(db, tripId, existing ? { ...mutation, existing } : mutation)
  }

  /**
   * Every row the server has not settled: a mutation on its way, or one it
   * refused that waits for the person. A server row arriving for one of
   * these keeps the device's value of those fields. Keyed by `rowKey`.
   */
  async unsettledByRow(db: MonkiTripsDb): Promise<UnsettledRows> {
    return unsettledRows(fifo(await db.outbox.toArray()))
  }

  /**
   * The oldest pending entry that may go now: nothing older holds it back
   * (`freeEntries`) and its backoff is over. One that never gets an answer
   * goes last, so it does not take the turn of the others every time.
   */
  async nextToSend(): Promise<OutboxRecord | undefined> {
    const now = Date.parse(this.clock())
    const ready = freeEntries(await queued(await this.database)).filter(
      (entry) => entry.nextAttemptAt === null || Date.parse(entry.nextAttemptAt) <= now
    )
    return ready.find((entry) => !isStuck(entry)) ?? ready[0]
  }

  /**
   * `nextToSend`, already marked `syncing`: in one step, so two tabs never
   * take the same entry, nor two of one row. Entries a killed tab left
   * `syncing` come back first, once their lease is over. Its `sentAt` is the
   * claim: whoever settles the answer says it, as another tab may have taken
   * the entry over meanwhile.
   */
  async claimNext(): Promise<OutboxRecord | undefined> {
    const db = await this.database
    return db.transaction('rw', db.outbox, async () => {
      const now = Date.parse(this.clock())
      for (const entry of await db.outbox.where('state').equals('syncing').toArray()) {
        if (isAbandoned(entry, now)) {
          await this.applyMove(db, entry, 'reset', {})
        }
      }
      const next = await this.nextToSend()
      if (next) {
        await this.applyMove(db, next, 'send', {})
      }
      return next && db.outbox.get(next.id)
    })
  }

  /** Whether `claimed` is still being sent under that claim, read in the caller's transaction. */
  async holdsClaim(db: MonkiTripsDb, claimed: OutboxRecord): Promise<boolean> {
    return isClaim(await db.outbox.get(claimed.id), claimed.sentAt)
  }

  markSyncing(id: string): Promise<void> {
    return this.move(id, 'send')
  }

  /** The server applied it: the entry leaves the outbox. */
  acknowledge(id: string): Promise<void> {
    return this.move(id, 'acknowledged')
  }

  /** `acknowledge` inside the caller's transaction. */
  acknowledgeIn(db: MonkiTripsDb, id: string): Promise<void> {
    return this.moveIn(db, id, 'acknowledged')
  }

  /**
   * The server settled entry `id`: what it carried is the person's newer
   * word over the older refused changes of the row, which lose those
   * fields, and leave when nothing else is left of them. A deletion takes
   * every older change of the row and of the rows that went with it, refused
   * or still waiting (one stuck without an answer, one asked for again): the
   * server could only refuse them, or bring back a row it has forgotten.
   * Inside the caller's transaction, before acknowledging `id`.
   */
  async supersedeIn(db: MonkiTripsDb, id: string): Promise<void> {
    const entries = fifo(await db.outbox.toArray())
    const index = entries.findIndex((entry) => entry.id === id)
    const settled = entries[index] && outboxMutation(entries[index])
    if (!settled) {
      return
    }
    for (const older of entries.slice(0, index)) {
      const mutation = outboxMutation(older)
      if (!mutation || older.state === 'syncing') {
        continue
      }
      const sameRow = mutation.entity === settled.entity && mutation.id === settled.id
      if (settled.op === 'delete') {
        if (sameRow || entries[index].cascade?.includes(mutation.id)) {
          await this.moveIn(db, older.id, 'superseded')
        }
        continue
      }
      if (older.state !== 'failed' || !sameRow) {
        continue
      }
      const fields = Object.entries(mutation.changes)
      const left = fields.filter(([field]) => !(field in settled.changes))
      if (left.length === 0 && fields.length > 0) {
        await this.moveIn(db, older.id, 'superseded')
      } else if (left.length < fields.length) {
        const payload: OutboxMutation = { ...mutation, changes: Object.fromEntries(left) }
        await db.outbox.update(older.id, { payload })
      }
    }
  }

  /**
   * The server refused it (4xx): kept as failed with the server's message.
   * With a `claim`, here and below, nothing happens once it is over.
   */
  reject(id: string, message: string, claim?: string): Promise<void> {
    return this.move(id, 'rejected', { error: message }, claim)
  }

  /** No answer (network error, 5xx): back to pending after a backoff. */
  scheduleRetry(id: string, claim?: string): Promise<void> {
    return this.move(
      id,
      'reset',
      (entry) => ({
        attempts: entry.attempts + 1,
        nextAttemptAt: new Date(Date.parse(this.clock()) + backoffMs(entry.attempts)).toISOString(),
      }),
      claim
    )
  }

  /**
   * No answer to a push that was only a try (the pull before it had failed):
   * back to pending as it was, so the next sync sends it without a wait.
   */
  putBack(id: string, claim?: string): Promise<void> {
    return this.move(id, 'reset', {}, claim)
  }

  /** Pending entries that wait out a backoff may go now: a new session started. */
  async forgetBackoff(): Promise<void> {
    const db = await this.database
    await db.outbox.where('state').equals('pending').modify({ nextAttemptAt: null })
  }

  /**
   * User action on a failed entry: send it again now, attempts start over.
   * The "Pending" sheet goes through `FailedChangesService`, which also
   * sends the row's current values.
   */
  async retry(id: string): Promise<void> {
    await this.retryIn(await this.database, id)
  }

  /** `retry` inside the caller's transaction, sending `payload` instead when given. */
  retryIn(db: MonkiTripsDb, id: string, payload?: OutboxMutation): Promise<void> {
    return this.moveIn(db, id, 'retry', {
      attempts: 0,
      nextAttemptAt: null,
      error: null,
      ...(payload ? { payload } : {}),
    })
  }

  /**
   * User action on a failed entry: drop it. Only the entry: the row keeps
   * its refused values. `FailedChangesService` also puts the server's back.
   */
  async discard(id: string): Promise<void> {
    await this.discardIn(await this.database, id)
  }

  /** `discard` inside the caller's transaction. */
  discardIn(db: MonkiTripsDb, id: string): Promise<void> {
    return this.moveIn(db, id, 'discard')
  }

  /** Boot: entries left `syncing` by a crash go back to pending. */
  async resetSyncing(): Promise<void> {
    const db = await this.database
    await db.transaction('rw', db.outbox, async () => {
      const caught = await db.outbox.where('state').equals('syncing').toArray()
      for (const entry of caught) {
        await this.applyMove(db, entry, 'reset', {})
      }
    })
  }

  private async move(
    id: string,
    event: OutboxEvent,
    changes: Partial<OutboxRecord> | ((entry: OutboxRecord) => Partial<OutboxRecord>) = {},
    claim?: string
  ): Promise<void> {
    await this.moveIn(await this.database, id, event, changes, claim)
  }

  private async moveIn(
    db: MonkiTripsDb,
    id: string,
    event: OutboxEvent,
    changes: Partial<OutboxRecord> | ((entry: OutboxRecord) => Partial<OutboxRecord>) = {},
    claim?: string
  ): Promise<void> {
    await db.transaction('rw', db.outbox, async () => {
      const entry = await db.outbox.get(id)
      if (claim !== undefined && !isClaim(entry, claim)) {
        return
      }
      if (!entry) {
        throw new Error(`Outbox entry not found: ${id}`)
      }
      await this.applyMove(
        db,
        entry,
        event,
        typeof changes === 'function' ? changes(entry) : changes
      )
    })
  }

  private async applyMove(
    db: MonkiTripsDb,
    entry: OutboxRecord,
    event: OutboxEvent,
    changes: Partial<OutboxRecord>
  ): Promise<void> {
    const next = transition(entry.state, event)
    if ('removed' in next) {
      await db.outbox.delete(entry.id)
    } else {
      const { state } = next
      const sentAt = state === 'syncing' ? this.clock() : undefined
      await db.outbox.put({ ...entry, ...changes, state, sentAt })
    }
  }
}

/** Whether the entry is being sent, and since `claim`. */
function isClaim(entry: OutboxRecord | undefined, claim: string | undefined): boolean {
  return entry?.state === 'syncing' && entry.sentAt === claim
}

/** What waits or is being sent, oldest first. */
async function queued(db: MonkiTripsDb): Promise<OutboxRecord[]> {
  return fifo(await db.outbox.where('state').anyOf('pending', 'syncing').toArray())
}

/** The rows these entries, oldest first, still change. */
function unsettledRows(entries: readonly OutboxRecord[]): UnsettledRows {
  const rows = new Map<
    string,
    UnsettledRow & {
      fields: Set<string>
      changes: Record<string, unknown>
      doubted: Map<string, string>
    }
  >()
  for (const entry of entries) {
    const mutation = outboxMutation(entry)
    if (!mutation) {
      continue
    }
    const { id } = mutation
    const table = ENTITY_TABLES[mutation.entity]
    const key = rowKey(table, id)
    const row = rows.get(key) ?? {
      table,
      id,
      fields: new Set<string>(),
      changes: {},
      doubted: new Map<string, string>(),
      syncState: 'pending',
    }
    if (mutation.op === 'delete') {
      row.fields.add('*')
    }
    for (const [field, value] of Object.entries(mutation.changes)) {
      row.fields.add(field)
      row.changes[field] = value
      if (entry.state === 'failed' && !entry.supersedes) {
        row.doubted.set(field, mutation.changedAt)
      } else {
        row.doubted.delete(field)
      }
    }
    if (entry.state === 'failed') {
      row.syncState = 'failed'
    }
    rows.set(key, row)
  }
  return rows
}

/** Oldest first; UUIDv7 ids break ties within the same instant. */
export function fifo(entries: OutboxRecord[]): OutboxRecord[] {
  return [...entries].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )
}
