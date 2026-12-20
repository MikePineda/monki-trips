import {
  DOCUMENT,
  DestroyRef,
  Injectable,
  Injector,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core'
import { SessionStore } from '../session/session.store'
import { applyServerChange, serverChangeTables } from './apply-server-change'
import { CLOCK } from './clock'
import type { MonkiTripsDb } from './db'
import { syncedEntitiesKey } from './entity-tables'
import {
  META_CURSOR,
  META_DEVICE_USER,
  META_LAST_PULL_AT,
  META_SYNCED_ENTITIES,
  MetaStore,
} from './meta.store'
import { OnlineStore } from './online.store'
import { OFFLINE_DB } from './offline-db'
import { OutboxStore, rowKey } from './outbox.store'
import { restoreRows } from './outbox-values'
import {
  SYNC_TABLES,
  type ExpenseShareRecord,
  type OutboxRecord,
  type SyncRowMap,
  type SyncTable,
} from './records'
import { settleSyncState } from './settle-sync-state'
import { SYNC_API, SyncCursorExpired, type SyncPushResult } from './sync-api'
import { SYNC_NOTIFIER } from './sync-notifier'

/** Pull period while the app is visible. */
export const PULL_INTERVAL_MS = 5 * 60 * 1000

/** Tables scoped by `tripId` (everything but the trips themselves). */
const TRIP_SCOPED_TABLES: readonly SyncTable[] = SYNC_TABLES.filter((table) => table !== 'trips')

/**
 * Keeps Dexie and the server in step. Pull refills the local tables from
 * the stored cursor, page after page, and drops the trips the account no
 * longer belongs to; push sends the outbox FIFO, one mutation at a time.
 * Nothing runs until `start()`: then it syncs once somebody is signed in
 * (at boot or after a sign-in), when the network comes back, when the app
 * returns to the foreground, every 5 minutes while visible, and pulls after
 * every push that got an answer. Signed out it never calls the server; the
 * outbox keeps what is left for the same account's next sign-in.
 */
@Injectable({ providedIn: 'root' })
export class SyncService {
  private readonly database = inject(OFFLINE_DB)
  private readonly api = inject(SYNC_API)
  private readonly clock = inject(CLOCK)
  private readonly meta = inject(MetaStore)
  private readonly outbox = inject(OutboxStore)
  private readonly onlineStore = inject(OnlineStore)
  private readonly session = inject(SessionStore)
  private readonly notifier = inject(SYNC_NOTIFIER)
  private readonly document = inject(DOCUMENT)
  private readonly injector = inject(Injector)
  private readonly destroyRef = inject(DestroyRef)

  private readonly inFlight = signal(0)
  private pushing: Promise<void> | null = null
  /** Someone asked for a push while one was running: go round once more. */
  private pushAgain = false
  private started = false
  private recovering: Promise<void> | null = null

  /** True while a pull or a push is in flight. */
  readonly syncing = computed(() => this.inFlight() > 0)

  /** Idempotent; `SyncStarter` calls it once somebody is signed in. */
  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    void this.recover()

    let syncedFor: string | null = null
    let wasOnline = false
    effect(
      () => {
        const account = this.session.signedIn() ? (this.session.user()?.id ?? null) : null
        const online = this.onlineStore.online()
        const signedIn = account !== null && account !== syncedFor
        const reconnected = online && !wasOnline
        syncedFor = account
        wasOnline = online
        if (signedIn || reconnected) {
          untracked(() => this.trigger(() => this.syncForSession(signedIn)))
        }
      },
      { injector: this.injector }
    )

    const onVisibility = () => {
      if (this.visible()) {
        this.trigger(() => this.syncNow())
      }
    }
    this.document.addEventListener('visibilitychange', onVisibility)
    const timer = setInterval(() => {
      if (this.visible()) {
        this.trigger(() => this.pull())
      }
    }, PULL_INTERVAL_MS)
    this.destroyRef.onDestroy(() => {
      this.document.removeEventListener('visibilitychange', onVisibility)
      clearInterval(timer)
    })
  }

  /**
   * Fetches what changed since the stored cursor and applies it page by
   * page, each page atomically. An expired cursor (410) clears the device's
   * copy, keeps the outbox and starts over without a cursor.
   */
  async pull(): Promise<void> {
    await this.track(async () => {
      try {
        await this.pullPages()
      } catch (error) {
        if (!(error instanceof SyncCursorExpired)) {
          throw error
        }
        await this.clearCopy()
        await this.pullPages()
      }
    })
  }

  /**
   * Sends the outbox until it is empty or the network fails. A concurrent
   * call joins the push already running instead of starting a second one;
   * that one looks at the outbox again before it ends, so a mutation queued
   * while it was finishing is not left behind. Without an answer it just
   * ends: what could not go waits for its backoff and the next trigger.
   */
  push(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true
      return this.pushing
    }
    this.pushing = this.track(async () => {
      try {
        let answered: boolean
        do {
          this.pushAgain = false
          answered = await this.drain()
        } while (answered && this.pushAgain)
      } finally {
        // In the same step as the last look at `pushAgain`: a push asked for from here on starts anew.
        this.pushing = null
      }
    })
    return this.pushing
  }

  /** Pull, then push (which pulls again when the server answered). */
  async syncNow(): Promise<void> {
    await this.pull()
    await this.push()
  }

  /** A screen asks for a sync in the background: silent while offline or when the server fails. */
  requestSync(): void {
    void this.trigger(() => this.syncNow())
  }

  /** A screen queued a mutation: send it now when online, silently. */
  requestPush(): void {
    void this.trigger(() => this.push())
  }

  /**
   * Once, before anything is sent: entries left `syncing` by a crash go back
   * to pending, and the rows show again what the outbox holds for them.
   */
  private recover(): Promise<void> {
    this.recovering ??= this.recoverOutbox().catch((error: unknown) => {
      this.recovering = null
      throw error
    })
    return this.recovering
  }

  private async recoverOutbox(): Promise<void> {
    await this.outbox.resetSyncing()
    try {
      const db = await this.database
      await db.transaction('rw', serverChangeTables(db), async () =>
        restoreRows(db, await this.outbox.unsettledByRow(db))
      )
    } catch {
      // Only what the rows show: the outbox still holds every change, and the sync goes on.
    }
  }

  /** After a sign-in, what waits out a backoff (the old session's refusals) goes at once. */
  private async syncForSession(signedIn: boolean): Promise<void> {
    await this.recover()
    if (signedIn) {
      await this.outbox.forgetBackoff()
    }
    await this.syncNow()
  }

  private async pullPages(): Promise<void> {
    const entities = syncedEntitiesKey()
    // A newly mapped entity: the stored cursor skipped its rows, so the first page starts from scratch.
    let fromScratch = (await this.meta.get<string>(META_SYNCED_ENTITIES)) !== entities
    let hasMore = true
    const owner = await this.meta.get<string>(META_DEVICE_USER)
    while (hasMore) {
      if (this.signedOut()) {
        throw new Error('Nobody is signed in')
      }
      const stored = await this.meta.get<string>(META_CURSOR)
      const cursor = fromScratch ? null : (stored ?? null)
      fromScratch = false
      const result = await this.api.pull(cursor)
      const pulledAt = this.clock()
      const db = await this.database
      const ours = await db.transaction(
        'rw',
        [...SYNC_TABLES.map((table) => db.table(table)), db.aiConversations, db.meta, db.outbox],
        async () => {
          // A sign-out wiped the device while the server answered: these rows are no longer ours to keep.
          if ((await db.meta.get(META_DEVICE_USER))?.value !== owner) {
            return false
          }
          const unsettled = await this.outbox.unsettledByRow(db)
          for (const change of result.changes) {
            await applyServerChange(db, change, unsettled)
          }
          if (result.tripIds) {
            await dropOtherTrips(db, new Set(result.tripIds))
          }
          // Someone else moved the cursor, or cleared it to read everything again: theirs stands.
          const moved = (await db.meta.get(META_CURSOR))?.value !== stored
          await db.meta.bulkPut([
            ...(moved ? [] : [{ key: META_CURSOR, value: result.cursor }]),
            { key: META_LAST_PULL_AT, value: pulledAt },
            { key: META_SYNCED_ENTITIES, value: entities },
          ])
          return true
        }
      )
      hasMore = ours && result.hasMore === true
    }
  }

  /**
   * The device's copy of the trips (never the outbox nor the device facts)
   * and the cursor. A row with a refused change stays: the server may
   * never have had it, and then no pull would bring it back.
   */
  private async clearCopy(): Promise<void> {
    const db = await this.database
    await db.transaction('rw', [...serverChangeTables(db), db.meta], async () => {
      const unsettled = await this.outbox.unsettledByRow(db)
      const refused = (table: SyncTable, id: string) =>
        unsettled.get(rowKey(table, id))?.syncState === 'failed'
      for (const table of SYNC_TABLES) {
        await db
          .table(table)
          .filter((row: SyncRowMap[SyncTable]) =>
            table === 'expenseShares'
              ? !refused('expenses', (row as ExpenseShareRecord).expenseId)
              : !refused(table, row.id)
          )
          .delete()
      }
      await db.meta.delete(META_CURSOR)
    })
  }

  /** Sends what may go now, then pulls; false when it ended without an answer. */
  private async drain(): Promise<boolean> {
    await this.recover()
    let sent = false
    let answered = true
    for (let next = await this.outbox.nextToSend(); next; next = await this.outbox.nextToSend()) {
      answered = !this.signedOut() && (await this.send(next))
      if (!answered) {
        break
      }
      sent = true
    }
    if (sent) {
      await this.trigger(() => this.pull())
    }
    return answered
  }

  /** Sends one mutation; false when there was no answer (retry later). */
  private async send(mutation: OutboxRecord): Promise<boolean> {
    await this.outbox.markSyncing(mutation.id)
    let result: SyncPushResult
    try {
      result = await this.api.push([{ ...mutation, state: 'syncing' }])
    } catch {
      await this.outbox.scheduleRetry(mutation.id)
      return false
    }
    const rejected = result.rejected.find((entry) => entry.id === mutation.id)
    const conflict = result.conflicts.find((entry) => entry.id === mutation.id)
    const db = await this.database
    if (result.accepted.includes(mutation.id)) {
      await db.transaction('rw', [...serverChangeTables(db), db.meta], async () => {
        await this.outbox.supersedeIn(db, mutation.id)
        await this.outbox.acknowledgeIn(db, mutation.id)
        await settleSyncState(db, mutation)
        if (result.duplicates?.includes(mutation.id)) {
          // The pulls since the lost answer went past the server's row: read everything again.
          await db.meta.delete(META_CURSOR)
        }
      })
    } else if (rejected) {
      await this.outbox.reject(mutation.id, rejected.message)
      // The row shows "needs attention" until the person decides.
      await settleSyncState(db, mutation)
    } else if (conflict) {
      await db.transaction('rw', serverChangeTables(db), async () => {
        if (!conflict.serverRow.deleted) {
          await this.outbox.supersedeIn(db, mutation.id)
        }
        await this.outbox.acknowledgeIn(db, mutation.id)
        await applyServerChange(db, conflict.serverRow, await this.outbox.unsettledByRow(db))
      })
      this.notifier.conflictResolved()
    } else {
      // An answer that does not mention the mutation counts as no answer.
      await this.outbox.scheduleRetry(mutation.id)
      return false
    }
    await this.adoptServerShares(result.expenseShares ?? [])
    return true
  }

  /**
   * The split the server keeps for each pushed expense replaces the
   * device's, so a split that lost never stays behind (the pull skipped
   * those shares while it was pending). A split of the same expense still
   * in the outbox keeps the device's rows: a newer one until its own
   * answer, a refused one, like the rest of its expense, until the person
   * decides.
   */
  private async adoptServerShares(
    entries: NonNullable<SyncPushResult['expenseShares']>
  ): Promise<void> {
    if (entries.length === 0) {
      return
    }
    const db = await this.database
    await db.transaction('rw', [db.expenseShares, db.outbox], async () => {
      const unsettled = await this.outbox.unsettledByRow(db)
      for (const { expenseId, shares } of entries) {
        const fields = unsettled.get(rowKey('expenses', expenseId))?.fields
        if (fields && (fields.has('shares') || fields.has('*'))) {
          continue
        }
        await db.expenseShares.where('expenseId').equals(expenseId).delete()
        await db.expenseShares.bulkPut(shares)
      }
    })
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.inFlight.update((count) => count + 1)
    try {
      return await work()
    } finally {
      this.inFlight.update((count) => count - 1)
    }
  }

  /** Known to have no session; before the session is known it is not "signed out" yet. */
  private signedOut(): boolean {
    return untracked(this.session.state) === 'anonymous'
  }

  /**
   * Background triggers skip while offline or without a session, and never
   * throw: a later trigger retries.
   */
  private async trigger(work: () => Promise<void>): Promise<void> {
    if (!untracked(this.onlineStore.online) || !untracked(this.session.signedIn)) {
      return
    }
    try {
      await work()
    } catch {
      // No answer from the server: the next trigger tries again.
    }
  }

  private visible(): boolean {
    return this.document.visibilityState === 'visible'
  }
}

/** The server's list of trips is authoritative: anything else leaves the device. */
async function dropOtherTrips(db: MonkiTripsDb, tripIds: ReadonlySet<string>): Promise<void> {
  const gone = (await db.trips.toCollection().primaryKeys()).filter((id) => !tripIds.has(id))
  if (gone.length === 0) {
    return
  }
  await db.trips.bulkDelete(gone)
  for (const table of TRIP_SCOPED_TABLES) {
    await db.table(table).where('tripId').anyOf(gone).delete()
  }
  // Not a sync table, but private to the trip all the same.
  await db.aiConversations.where('tripId').anyOf(gone).delete()
}
