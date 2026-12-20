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
import { BASE_BACKOFF_MS } from '../../domain/sync-backoff'
import { ApiFailure } from '../api/api-failure'
import { SessionStore } from '../session/session.store'
import { applyServerChange, serverChangeTables } from './apply-server-change'
import { CLOCK } from './clock'
import type { MonkiTripsDb } from './db'
import { ENTITY_TABLES, syncedEntitiesKey } from './entity-tables'
import {
  META_CURSOR,
  META_DEVICE_USER,
  META_LAST_PULL_AT,
  META_REREAD,
  META_SYNCED_ENTITIES,
  MetaStore,
} from './meta.store'
import { outboxMutation } from './mutation'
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
import { SYNC_API, SyncCursorExpired, type SyncPullResult, type SyncPushResult } from './sync-api'
import { SYNC_NOTIFIER } from './sync-notifier'

/** Pull period while the app is visible. */
export const PULL_INTERVAL_MS = 5 * 60 * 1000

/** How many times in a row a pull may find the cursor moved by another before it gives up. */
const MAX_LOST_RACES = 3

/** Tables scoped by `tripId` (everything but the trips themselves). */
const TRIP_SCOPED_TABLES: readonly SyncTable[] = SYNC_TABLES.filter((table) => table !== 'trips')

/**
 * Keeps Dexie and the server in step. Pull refills the local tables from
 * the stored cursor, page after page, and drops the trips the account no
 * longer belongs to; push sends the outbox FIFO, one mutation at a time.
 * Nothing runs until `start()`: then it syncs once somebody is signed in
 * (at boot or after a sign-in), when the network comes back, when the app
 * returns to the foreground and every 5 minutes while visible; it pushes
 * again when a backoff ends and pulls after every push that got an answer.
 * Signed out it never calls the server; the outbox keeps what is left for
 * the same account's next sign-in. A 401 ends the session, as it does for
 * every other call, so the person is asked to sign in.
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
  /**
   * The running push is only a try, because the pull before it failed: a
   * change that gets no answer is put back as it was. An ordinary push
   * asked for meanwhile ends this, and sends that change itself.
   */
  private trying = false
  /** A try put a change back: no backoff will wake it. */
  private putBack = false
  private started = false
  private recovering: Promise<void> | null = null
  private readonly foreground = signal(true)
  /** Moves every time a push ends, to look at the backoffs again. */
  private readonly pushesEnded = signal(0)

  /** True while a pull or a push is in flight. */
  readonly syncing = computed(() => this.inFlight() > 0)

  /**
   * Idempotent; `SyncStarter` calls it once somebody is signed in, and so
   * does the first screen that asks for a sync or a push.
   */
  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    // A failure is not the end of it: the next push recovers again before it sends.
    this.recover().catch(() => undefined)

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

    this.foreground.set(this.visible())
    effect(
      (onCleanup) => {
        this.pushesEnded()
        const at = this.outbox.nextRetryAt()
        if (
          at === null ||
          !this.foreground() ||
          !this.onlineStore.online() ||
          !this.session.signedIn()
        ) {
          return
        }
        // Never sooner than the shortest backoff, so a push that cannot run does not loop.
        const wait = Math.max(BASE_BACKOFF_MS, Date.parse(at) - Date.parse(this.clock()))
        const wake = setTimeout(() => this.requestPush(), wait)
        onCleanup(() => clearTimeout(wake))
      },
      { injector: this.injector }
    )

    const onVisibility = () => {
      this.foreground.set(this.visible())
      if (this.visible()) {
        this.trigger(() => this.syncNow())
      }
    }
    this.document.addEventListener('visibilitychange', onVisibility)
    const timer = setInterval(() => {
      if (this.visible()) {
        this.trigger(() => this.syncNow())
      }
    }, PULL_INTERVAL_MS)
    this.destroyRef.onDestroy(() => {
      this.document.removeEventListener('visibilitychange', onVisibility)
      clearInterval(timer)
    })
  }

  /**
   * Fetches what changed since the stored cursor and applies it page by
   * page, each page atomically; after a lost answer it then reads every row
   * again (`META_REREAD`). An expired cursor (410) clears the device's
   * copy, keeps the outbox and the rows it changes, and starts over without
   * a cursor.
   */
  async pull(): Promise<void> {
    await this.track(async () => {
      const owner = await this.meta.get<string>(META_DEVICE_USER)
      try {
        await this.pullPages(owner)
      } catch (error) {
        if (!(error instanceof SyncCursorExpired)) {
          throw error
        }
        if (await this.clearCopy(owner)) {
          await this.pullPages(owner)
        }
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
    this.trying = false
    return this.startPush()
  }

  /**
   * The push after a failed pull. On a weak signal a small change may get
   * through where a page of rows did not. With no network at all it is one
   * lost request, and it must cost the change nothing: no attempt counted
   * and no backoff, so the next sync sends it at once, as if this push had
   * never been tried. A push already running goes on as it was.
   */
  private tryPush(): Promise<void> {
    this.trying ||= this.pushing === null
    return this.startPush()
  }

  private startPush(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true
      return this.pushing
    }
    this.pushing = this.track(async () => {
      try {
        let answered: boolean
        do {
          this.pushAgain = false
          this.putBack = false
          answered = await this.drain()
          // An ordinary push that joined a try still sends the change the try put back.
        } while (this.pushAgain && (answered || (this.putBack && !this.trying)))
      } finally {
        // In the same step as the last look at `pushAgain`: a push asked for from here on starts anew.
        this.pushing = null
        this.trying = false
        this.pushesEnded.update((count) => count + 1)
      }
    })
    return this.pushing
  }

  /**
   * Pull, then push (which pulls again when the server answered). A pull
   * that fails does not hold back what waits: that is tried too, and the
   * caller gets the pull's error afterwards. Not after a 401: the session
   * that asked is over, and a newer one starts its own sync.
   */
  async syncNow(): Promise<void> {
    try {
      await this.pull()
    } catch (error) {
      if (!(error instanceof ApiFailure && error.isStatus(401))) {
        await this.trigger(() => this.tryPush())
      }
      throw error
    }
    await this.push()
  }

  /** A screen asks for a sync in the background: silent while offline or when the server fails. */
  requestSync(): void {
    untracked(() => this.start())
    void this.trigger(() => this.syncNow())
  }

  /** A screen queued a mutation: send it now when online, silently. */
  requestPush(): void {
    untracked(() => this.start())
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
      if ((await db.outbox.count()) === 0) {
        // Nothing to put back: the first screen reads its tables without waiting for this.
        return
      }
      await db.transaction('rw', serverChangeTables(db), async () =>
        restoreRows(db, await this.outbox.unsettledByRow(db))
      )
    } catch {
      // Only what the rows show: the outbox still holds every change, and the sync goes on.
    }
  }

  /**
   * After a sign-in, what waits out a backoff (the old session's refusals)
   * goes at once, what a push of the old session was still sending included.
   */
  private async syncForSession(signedIn: boolean): Promise<void> {
    await this.recover()
    if (signedIn) {
      await this.pushing?.catch(() => undefined)
      await this.outbox.forgetBackoff()
    }
    await this.syncNow()
  }

  /**
   * First from the stored cursor to the end, then, when a lost answer asked
   * for it, every row from scratch. That second reading never touches the
   * stored cursor: a pull from scratch leaves tombstones out and answers a
   * cursor already past them, while the stored one still brings them.
   * A newly mapped entity asks for it too: the stored cursor skipped its
   * rows. Writes nothing once the device is not `owner`'s any more.
   */
  private async pullPages(owner: string | undefined): Promise<void> {
    const entities = syncedEntitiesKey()
    let lostRaces = 0
    let upToDate = false
    for (;;) {
      if (this.signedOut()) {
        throw new Error('Nobody is signed in')
      }
      const stored = await this.meta.get<string>(META_CURSOR)
      const reread: string | undefined = upToDate
        ? await this.meta.get<string>(META_REREAD)
        : undefined
      if (upToDate && reread === undefined) {
        return
      }
      const result: SyncPullResult = await this.ask(() => this.api.pull((reread ?? stored) || null))
      const pulledAt = this.clock()
      const db = await this.database
      const outcome = await db.transaction(
        'rw',
        [...SYNC_TABLES.map((table) => db.table(table)), db.aiConversations, db.meta, db.outbox],
        async () => {
          // Before any row is written: this page may be older than what the device holds by now.
          if ((await db.meta.get(META_DEVICE_USER))?.value !== owner) {
            return 'ended'
          }
          const current = (await db.meta.get(META_CURSOR))?.value
          if (current !== stored) {
            // Cleared: whoever did it (an expired cursor, a sign-out) reads everything again.
            return current === undefined ? 'ended' : 'moved'
          }
          const newMapping = (await db.meta.get(META_SYNCED_ENTITIES))?.value !== entities
          if (upToDate && newMapping) {
            // Another version of the app, in another tab, needs rows this one skips: it reads them.
            return 'ended'
          }
          if (upToDate && (await db.meta.get(META_REREAD))?.value !== reread) {
            // Another pull got further with it, or one more lost answer starts it over.
            return 'moved'
          }
          const unsettled = await this.outbox.unsettledByRow(db)
          for (const change of result.changes) {
            await applyServerChange(db, change, unsettled)
          }
          if (result.tripIds) {
            await dropOtherTrips(db, new Set(result.tripIds))
          }
          await db.meta.put({ key: META_LAST_PULL_AT, value: pulledAt })
          if (!upToDate) {
            await db.meta.bulkPut([
              { key: META_CURSOR, value: result.cursor },
              { key: META_SYNCED_ENTITIES, value: entities },
              // In one step with the mapping, so it is never taken as read. Without a cursor this is it.
              ...(newMapping && stored ? [{ key: META_REREAD, value: '' }] : []),
            ])
          } else if (result.hasMore) {
            await db.meta.put({ key: META_REREAD, value: result.cursor })
          } else {
            await db.meta.delete(META_REREAD)
          }
          return 'stored'
        }
      )
      if (outcome === 'moved') {
        lostRaces += 1
        if (lostRaces > MAX_LOST_RACES) {
          throw new Error('Other pulls kept moving the cursor')
        }
        continue
      }
      if (outcome === 'ended') {
        return
      }
      lostRaces = 0
      upToDate ||= result.hasMore !== true
    }
  }

  /**
   * The device's copy of the trips (never the outbox nor the device facts)
   * and the cursor. A row with a change the server has not settled stays:
   * the server may never have had it, and then no pull would bring it back.
   * So does its trip, which the next pull drops with all of it when it is
   * not the account's any more. False, with nothing cleared, when the
   * device is not `owner`'s any more: the copy is somebody else's.
   */
  private async clearCopy(owner: string | undefined): Promise<boolean> {
    const db = await this.database
    return db.transaction('rw', [...serverChangeTables(db), db.meta], async () => {
      if ((await db.meta.get(META_DEVICE_USER))?.value !== owner) {
        return false
      }
      const unsettled = await this.outbox.unsettledByRow(db)
      const trips = new Set((await db.outbox.toArray()).map((entry) => entry.tripId))
      const stays = (table: SyncTable, row: SyncRowMap[SyncTable]) =>
        table === 'expenseShares'
          ? unsettled
              .get(rowKey('expenses', (row as ExpenseShareRecord).expenseId))
              ?.fields.has('shares')
          : unsettled.has(rowKey(table, row.id)) || (table === 'trips' && trips.has(row.id))
      for (const table of SYNC_TABLES) {
        await db
          .table(table)
          .filter((row: SyncRowMap[SyncTable]) => !stays(table, row))
          .delete()
      }
      // Without a copy everything is read from scratch anyway.
      await db.meta.bulkDelete([META_CURSOR, META_REREAD])
      return true
    })
  }

  /**
   * One request. A 401 means the session that made it is over: the person is
   * asked to sign in, unless a newer session has started meanwhile.
   */
  private async ask<T>(request: () => Promise<T>): Promise<T> {
    const asking = untracked(this.session.user)
    try {
      return await request()
    } catch (error) {
      if (asking !== null && untracked(this.session.user) === asking) {
        await this.session.handleUnauthorized(error)
      }
      throw error
    }
  }

  /** Sends what may go now, then pulls; false when it ended without an answer. */
  private async drain(): Promise<boolean> {
    await this.recover()
    let sent = false
    let answered = true
    while (answered) {
      const allowed = await this.maySend()
      const next = allowed ? await this.outbox.claimNext() : undefined
      if (!next) {
        answered = allowed
        break
      }
      answered = await this.send(next)
      sent ||= answered
    }
    if (sent) {
      await this.trigger(() => this.pull())
    }
    return answered
  }

  /** The outbox belongs to the device's account: nobody else's session sends it. */
  private async maySend(): Promise<boolean> {
    const owner = await this.meta.get<string>(META_DEVICE_USER)
    const account = untracked(this.session.user)?.id
    return !this.signedOut() && (owner === undefined || account === undefined || owner === account)
  }

  /** No answer: it waits out a backoff, unless it was sent as a try only. */
  private async unanswered({ id, sentAt }: OutboxRecord, tried: boolean): Promise<void> {
    if (tried) {
      this.putBack = true
      await this.outbox.putBack(id, sentAt)
    } else {
      await this.outbox.scheduleRetry(id, sentAt)
    }
  }

  /**
   * Sends one mutation, claimed already; false when there was no answer
   * (retry later). An answer that comes after another tab took the entry
   * over settles nothing: that tab gets its own, a `duplicate` when this one
   * had landed, and reads every row again for it.
   */
  private async send(mutation: OutboxRecord): Promise<boolean> {
    const tried = this.trying
    let result: SyncPushResult
    try {
      result = await this.ask(() => this.api.push([{ ...mutation, state: 'syncing' }]))
    } catch (error) {
      const staleToken = error instanceof ApiFailure && error.is('E_BAD_CSRF_TOKEN')
      // The server is there: with a new token the change goes at the end of its first backoff.
      await this.unanswered(mutation, tried && !staleToken)
      if (staleToken) {
        // What a push of an expired session gets: a pull renews the token, or gets the 401.
        await this.trigger(() => this.pull())
      }
      return false
    }
    const rejected = result.rejected.find((entry) => entry.id === mutation.id)
    const conflict = result.conflicts.find((entry) => entry.id === mutation.id)
    const db = await this.database
    /** Whether the answer still counts; read in the transaction that settles it. */
    let current = true
    if (result.accepted.includes(mutation.id)) {
      await db.transaction('rw', [...serverChangeTables(db), db.meta], async () => {
        current = await this.outbox.holdsClaim(db, mutation)
        if (!current) {
          return
        }
        await this.outbox.supersedeIn(db, mutation.id)
        await this.outbox.acknowledgeIn(db, mutation.id)
        await dropDeletedRow(db, mutation)
        await settleSyncState(db, mutation)
        if (result.duplicates?.includes(mutation.id)) {
          // The pulls since the lost answer went past rows this change hid: read everything again.
          await db.meta.put({ key: META_REREAD, value: '' })
        }
      })
    } else if (rejected) {
      await this.outbox.reject(mutation.id, rejected.message, mutation.sentAt)
      // The row shows "needs attention" until the person decides.
      await settleSyncState(db, mutation)
    } else if (conflict) {
      await db.transaction('rw', serverChangeTables(db), async () => {
        current = await this.outbox.holdsClaim(db, mutation)
        if (!current) {
          return
        }
        if (!conflict.serverRow.deleted) {
          await this.outbox.supersedeIn(db, mutation.id)
        }
        await this.outbox.acknowledgeIn(db, mutation.id)
        await applyServerChange(db, conflict.serverRow, await this.outbox.unsettledByRow(db))
      })
      if (current) {
        this.notifier.conflictResolved()
      }
    } else {
      // An answer that does not mention the mutation counts as no answer.
      await this.unanswered(mutation, tried)
      return false
    }
    if (current) {
      await this.adoptServerShares(result.expenseShares ?? [])
    }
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

/** The row of an accepted deletion, should the device still (or again) hold it: no pull may bring its tombstone. */
async function dropDeletedRow(db: MonkiTripsDb, entry: OutboxRecord): Promise<void> {
  const mutation = outboxMutation(entry)
  const table = mutation?.op === 'delete' ? ENTITY_TABLES[mutation.entity] : undefined
  if (mutation && table) {
    await db.table(table).delete(mutation.id)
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
