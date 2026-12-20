import 'fake-indexeddb/auto'
import { Component } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { Router, provideRouter } from '@angular/router'
import { FAKE_SESSION_USER, FakeSessionApi } from '../../../testing/fake-session-api'
import {
  RecordingSyncNotifier,
  TestClock,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { ApiFailure } from '../api/api-failure'
import { SESSION_API } from '../session/session-api'
import { SessionStore } from '../session/session.store'
import type { MonkiTripsDb } from './db'
import {
  META_CURSOR,
  META_DEVICE_USER,
  META_LAST_PULL_AT,
  META_SESSION,
  META_SYNCED_ENTITIES,
  MetaStore,
} from './meta.store'
import { syncedEntitiesKey } from './entity-tables'
import { OutboxStore } from './outbox.store'
import type { EmergencyRecord, ExpenseRecord, TaskRecord } from './records'
import { SyncCursorExpired } from './sync-api'
import { FakeSyncApi } from '../../../testing/fake-sync-api'
import { SyncService } from './sync.service'
import { toEventRecord } from './event-record'
import {
  DEMO_TRIP_RECORD,
  blankEvent,
  blankSeat,
  blankSegment,
  blankStop,
} from '../../../testing/fake-trip-content'
import { toSeatRecord } from './seat-record'
import { toSegmentRecord } from './segment-record'
import { toStopRecord } from './stop-record'
import { TripContentStore } from './trip-content.store'
import { expenseRecord } from '../../../testing/money-fixtures'

const EXPENSE: ExpenseRecord = expenseRecord({
  id: 'x1',
  tripId: 't1',
  spentOn: '2027-01-16',
  description: 'Synthetic lunch',
  amountMinor: 1250,
  currency: 'EUR',
  updatedAt: '2026-11-07T11:00:00.000Z',
  syncState: 'pending',
})

const TASK: TaskRecord = {
  id: 'k1',
  tripId: 't1',
  eventId: null,
  title: 'Synthetic task',
  titleKey: null,
  notes: null,
  dueOn: '2027-01-10',
  priority: 'normal',
  doneAt: null,
  doneBy: null,
  origin: 'manual',
  sourceDocumentId: null,
  templateItemKey: null,
  updatedAt: '2026-11-07T11:00:00.000Z',
}

const SERVER_EXPENSE: ExpenseRecord = expenseRecord({
  id: 'x1',
  tripId: 't1',
  spentOn: '2027-01-16',
  description: 'Synthetic lunch (edited by another member)',
  amountMinor: 1800,
  currency: 'EUR',
  updatedAt: '2026-11-07T11:30:00.000Z',
})

describe('SyncService', () => {
  let db: MonkiTripsDb
  let clock: TestClock
  let api: FakeSyncApi
  let notifier: RecordingSyncNotifier
  let sync: SyncService
  let outbox: OutboxStore
  let meta: MetaStore

  beforeEach(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    clock = new TestClock()
    api = new FakeSyncApi()
    notifier = new RecordingSyncNotifier()
    TestBed.configureTestingModule({
      providers: provideOfflineTesting({ db, clock, api, notifier }),
    })
    sync = TestBed.inject(SyncService)
    outbox = TestBed.inject(OutboxStore)
    meta = TestBed.inject(MetaStore)
    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  it('server wins on conflict and shows a toast', async () => {
    await db.expenses.put(EXPENSE)
    const queued = await outbox.enqueue({ tripId: 't1', kind: 'expense.update', payload: EXPENSE })
    api.conflictNext(queued.id, { table: 'expenses', row: SERVER_EXPENSE })

    await sync.push()

    expect(await db.expenses.get('x1')).toEqual(SERVER_EXPENSE)
    expect(await db.outbox.get(queued.id)).toBeUndefined()
    expect(notifier.conflicts).toBe(1)
  })

  it('pull cursor is persisted in meta', async () => {
    clock.now = '2026-11-07T13:14:15.000Z'

    await sync.pull()

    expect(api.calls).toEqual([{ kind: 'pull', cursor: null }])
    expect(await meta.get(META_CURSOR)).toBe('fake-1')
    expect(await meta.get(META_LAST_PULL_AT)).toBe('2026-11-07T13:14:15.000Z')
  })

  it('the next pull sends the stored cursor', async () => {
    await sync.pull()
    await sync.pull()

    expect(api.calls).toEqual([
      { kind: 'pull', cursor: null },
      { kind: 'pull', cursor: 'fake-1' },
    ])
  })

  it('a pull upserts changed rows and applies deletes', async () => {
    await db.expenses.put(EXPENSE)
    await db.tasks.put({ ...TASK, title: 'Old', updatedAt: 'x' })
    api.queuePullChanges(
      { table: 'expenses', row: EXPENSE, deleted: true },
      { table: 'tasks', row: { ...TASK, title: 'New', doneAt: '2026-11-07T11:00:00.000Z' } },
      {
        table: 'events',
        row: toEventRecord(
          blankEvent({ id: 'e1', tripId: 't1', startsOn: '2027-01-15', title: 'Fly' })
        ),
      }
    )

    await sync.pull()

    expect(await db.expenses.get('x1')).toBeUndefined()
    expect(await db.tasks.get('k1')).toMatchObject({
      title: 'New',
      doneAt: '2026-11-07T11:00:00.000Z',
    })
    expect(await db.events.get('e1')).toMatchObject({ title: 'Fly' })
  })

  it('a newly mapped entity goes on from the cursor, then reads everything from scratch once', async () => {
    await meta.set(META_CURSOR, 'from-an-older-mapping')
    await meta.set(META_SYNCED_ENTITIES, 'event,task,trip')

    await sync.pull()
    await sync.pull()

    expect(api.calls).toEqual([
      { kind: 'pull', cursor: 'from-an-older-mapping' },
      { kind: 'pull', cursor: null },
      { kind: 'pull', cursor: 'fake-1' },
    ])
    expect(await meta.get(META_SYNCED_ENTITIES)).toBe(syncedEntitiesKey())
  })

  it('a cursor stored before the mapping was recorded (a device upgraded from Dexie version 4) is read to its end, then everything from scratch once', async () => {
    await meta.set(META_CURSOR, 'from-before-the-money-mapping')

    await sync.pull()
    await sync.pull()

    expect(api.calls).toEqual([
      { kind: 'pull', cursor: 'from-before-the-money-mapping' },
      { kind: 'pull', cursor: null },
      { kind: 'pull', cursor: 'fake-1' },
    ])
    expect(await meta.get(META_SYNCED_ENTITIES)).toBe(syncedEntitiesKey())
  })

  it('the same mapping keeps pulling from the stored cursor', async () => {
    await meta.set(META_CURSOR, 'kept-cursor')
    await meta.set(META_SYNCED_ENTITIES, syncedEntitiesKey())

    await sync.pull()

    expect(api.calls).toEqual([{ kind: 'pull', cursor: 'kept-cursor' }])
  })

  it('the server print task replaces the optimistic one the device made for the document', async () => {
    await db.tasks.bulkPut([
      {
        ...TASK,
        id: 'local-print',
        origin: 'document',
        sourceDocumentId: 'doc-1',
        syncState: 'pending',
      },
      { ...TASK, id: 'other-doc', origin: 'document', sourceDocumentId: 'doc-2' },
    ])
    api.queuePullChanges({
      table: 'tasks',
      row: { ...TASK, id: 'server-print', origin: 'document', sourceDocumentId: 'doc-1' },
    })

    await sync.pull()

    expect((await db.tasks.toArray()).map((task) => task.id).sort()).toEqual([
      'other-doc',
      'server-print',
    ])
  })

  it('a failed pull keeps the old cursor and the old rows', async () => {
    await meta.set(META_CURSOR, 'kept')
    await meta.set(META_SYNCED_ENTITIES, syncedEntitiesKey())
    api.failNextPullWith(new TypeError('Failed to fetch'))

    await expect(sync.pull()).rejects.toThrow('Failed to fetch')

    expect(await meta.get(META_CURSOR)).toBe('kept')
    expect(await meta.get(META_LAST_PULL_AT)).toBeUndefined()
    expect(sync.syncing()).toBe(false)
  })

  it('a network error schedules a retry with backoff and leaves the entry pending', async () => {
    const first = await outbox.enqueue({ tripId: 't1', kind: 'expense.create', payload: {} })
    await outbox.enqueue({ tripId: 't1', kind: 'expense.create', payload: {} })
    api.failNextPushWith(new TypeError('Failed to fetch'))

    await sync.push()

    expect(api.pushedIds()).toEqual([first.id])
    expect(await db.outbox.get(first.id)).toMatchObject({
      state: 'pending',
      attempts: 1,
      nextAttemptAt: '2026-11-07T12:00:01.000Z',
    })
    expect(api.calls.some((call) => call.kind === 'pull')).toBe(false)
  })

  it('pushes the whole outbox one mutation at a time, oldest first, then pulls', async () => {
    const a = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
    const b = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })

    await sync.push()

    expect(api.calls).toEqual([
      { kind: 'push', ids: [a.id] },
      { kind: 'push', ids: [b.id] },
      { kind: 'pull', cursor: null },
    ])
    expect(await db.outbox.count()).toBe(0)
  })

  it('never runs two pushes at once', async () => {
    const a = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })

    await Promise.all([sync.push(), sync.push(), sync.push()])

    expect(api.pushedIds()).toEqual([a.id])
  })

  it('is syncing while a pull is in flight', async () => {
    const pulling = sync.pull()

    expect(sync.syncing()).toBe(true)
    await pulling
    expect(sync.syncing()).toBe(false)
  })

  it('sync now pulls, pushes and pulls again', async () => {
    const a = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })

    await sync.syncNow()

    expect(api.calls).toEqual([
      { kind: 'pull', cursor: null },
      { kind: 'push', ids: [a.id] },
      { kind: 'pull', cursor: 'fake-1' },
    ])
  })

  describe('when the pull of a sync fails', () => {
    const NO_ANSWER = new TypeError('Failed to fetch')

    it('what waits is sent all the same, and the caller still gets the error', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      api.failNextPullWith(NO_ANSWER)

      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)

      expect(api.calls).toEqual([
        { kind: 'pull', cursor: null },
        { kind: 'push', ids: [queued.id] },
        { kind: 'pull', cursor: null },
      ])
      expect(await db.outbox.count()).toBe(0)
    })

    it('without an answer to the push either, the change keeps its turn for the next sync', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      for (let round = 0; round < 6; round += 1) {
        api.failNextPullWith(NO_ANSWER)
        api.failNextPushWith(NO_ANSWER)
        await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)
      }
      // One doomed request per sync, and no backoff left behind by any of them.
      expect(api.pushedIds()).toHaveLength(6)
      expect(await db.outbox.get(queued.id)).toEqual(queued)

      await sync.syncNow()

      expect(await db.outbox.count()).toBe(0)
    })

    /** An ordinary push is asked for while the one after the failed pull travels, unanswered. */
    async function askedMeanwhile() {
      api.failNextPullWith(NO_ANSWER)
      let asked: Promise<void> | undefined
      vi.spyOn(api, 'push').mockImplementationOnce(async () => {
        asked = sync.push()
        throw NO_ANSWER
      })
      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)
      await asked
    }

    it('a push asked for meanwhile sends the change at once, as if nothing had been tried', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })

      await askedMeanwhile()

      expect(api.pushedIds()).toEqual([queued.id])
      expect(await db.outbox.count()).toBe(0)
    })

    it('and when that one gets no answer either, the change waits out a backoff as always', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      api.failNextPushWith(NO_ANSWER)

      await askedMeanwhile()

      expect(api.pushedIds()).toEqual([queued.id])
      expect(await db.outbox.get(queued.id)).toMatchObject({
        state: 'pending',
        attempts: 1,
        nextAttemptAt: '2026-11-07T12:00:01.000Z',
      })
    })

    it('a push asked for right after the change was put back still sends it', async () => {
      await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      api.failNextPullWith(NO_ANSWER)
      api.failNextPushWith(NO_ANSWER)
      const putBack = outbox.putBack.bind(outbox)
      let asked: Promise<void> | undefined
      vi.spyOn(outbox, 'putBack').mockImplementationOnce(async (id) => {
        await putBack(id)
        asked = sync.push()
      })

      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)
      await asked

      expect(await db.outbox.count()).toBe(0)
    })

    it('a push refused for its stale CSRF token goes again by itself: the pull after it renewed the token', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      api.failNextPullWith(NO_ANSWER)
      api.failNextPushWith(
        new ApiFailure({ kind: 'http', status: 403, code: 'E_BAD_CSRF_TOKEN', message: 'Stale' })
      )

      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)

      expect(api.calls.at(-1)).toEqual({ kind: 'pull', cursor: null })
      expect(await db.outbox.get(queued.id)).toMatchObject({
        state: 'pending',
        attempts: 1,
        nextAttemptAt: '2026-11-07T12:00:01.000Z',
      })
    })

    it('a later push that gets no answer waits out its backoff again', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      api.failNextPullWith(NO_ANSWER)
      api.failNextPushWith(NO_ANSWER)
      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)
      api.failNextPushWith(NO_ANSWER)

      await sync.push()

      expect(await db.outbox.get(queued.id)).toMatchObject({ attempts: 1 })
    })

    it('what a crash left half sent goes back to the queue before that push', async () => {
      const caught = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      await outbox.markSyncing(caught.id)
      api.failNextPullWith(NO_ANSWER)

      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)

      expect(api.pushedIds()).toEqual([caught.id])
      expect(await db.outbox.count()).toBe(0)
    })

    it('offline nothing is sent', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
      api.failNextPullWith(NO_ANSWER)

      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)

      expect(api.pushedIds()).toEqual([])
      expect(await db.outbox.get(queued.id)).toEqual(queued)
    })

    it('nothing is sent from a device that belongs to another account', async () => {
      const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      await meta.set(META_DEVICE_USER, 'somebody-else')
      api.failNextPullWith(NO_ANSWER)

      await expect(sync.syncNow()).rejects.toBe(NO_ANSWER)
      await sync.push()

      expect(api.pushedIds()).toEqual([])
      expect(await db.outbox.get(queued.id)).toEqual(queued)
    })
  })

  it('start puts interrupted mutations back and syncs', async () => {
    const caught = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
    await outbox.markSyncing(caught.id)

    sync.start()

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    expect(api.calls[0]).toEqual({ kind: 'pull', cursor: null })
    expect(api.pushedIds()).toEqual([caught.id])
  })

  it('with an empty outbox the start never locks the tables the first screen reads', async () => {
    const transaction = vi.spyOn(db, 'transaction')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))

    sync.start()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const locked = transaction.mock.calls.flatMap((call) => call[1] as unknown)
    expect(locked).toEqual([db.outbox])
  })

  it('does not start on its own', async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(api.calls).toEqual([])
  })

  it('pulls when the app comes back to the foreground', async () => {
    sync.start()
    await vi.waitFor(() => expect(api.calls.length).toBe(1))
    await vi.waitFor(() => expect(sync.syncing()).toBe(false))

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))

    await vi.waitFor(() => expect(api.calls.length).toBe(2))
    expect(api.calls[1]).toEqual({ kind: 'pull', cursor: 'fake-1' })
  })

  it('pulls every five minutes while visible, and not while hidden', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    sync.start()
    await vi.waitFor(() => expect(api.calls.length).toBe(1))
    await vi.waitFor(() => expect(sync.syncing()).toBe(false))

    vi.advanceTimersByTime(5 * 60 * 1000)
    await vi.waitFor(() => expect(api.calls.length).toBe(2))
    await vi.waitFor(() => expect(sync.syncing()).toBe(false))

    visibility.mockReturnValue('hidden')
    vi.advanceTimersByTime(5 * 60 * 1000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(api.calls.length).toBe(2)
  })

  it('a pulled row keeps the fields a pending mutation still carries', async () => {
    await db.tasks.put({ ...TASK, doneAt: '2026-11-07T12:00:00.000Z', syncState: 'pending' })
    await outbox.enqueue({
      tripId: 't1',
      kind: 'task.upsert',
      payload: {
        entity: 'task',
        op: 'upsert',
        id: 'k1',
        changes: { doneAt: '2026-11-07T12:00:00.000Z' },
        changedAt: '2026-11-07T12:00:00.000Z',
      },
    })
    api.queuePullChanges({
      table: 'tasks',
      row: { ...TASK, title: 'Renamed by a partner', updatedAt: '2026-11-07T12:00:01.000Z' },
    })

    await sync.pull()

    expect(await db.tasks.get('k1')).toMatchObject({
      title: 'Renamed by a partner',
      doneAt: '2026-11-07T12:00:00.000Z',
      syncState: 'pending',
    })
  })

  it('emergency fields merge per key while one key is pending', async () => {
    const local: EmergencyRecord = {
      id: 't1',
      tripId: 't1',
      content: { insurance: { provider: 'Demo Assure', policyNumber: 'DEMO-1', phone: null } },
      schemaVersion: 1,
      updatedAt: '2026-11-07T12:00:00.000Z',
      syncState: 'pending',
    }
    await db.emergency.put(local)
    await outbox.enqueue({
      tripId: 't1',
      kind: 'emergency.upsert',
      payload: {
        entity: 'emergency',
        op: 'upsert',
        id: 't1',
        changes: { insurance: local.content.insurance },
        changedAt: '2026-11-07T12:00:00.000Z',
      },
    })
    api.queuePullChanges({
      table: 'emergency',
      row: {
        ...local,
        syncState: undefined,
        content: {
          insurance: { provider: 'Older insurer', policyNumber: null, phone: null },
          embassy: { name: 'Consulate of Demo', phone: '+1 555 0100', address: null },
        },
        updatedAt: '2026-11-07T12:00:01.000Z',
      },
    })

    await sync.pull()

    expect((await db.emergency.get('t1'))?.content).toEqual({
      insurance: { provider: 'Demo Assure', policyNumber: 'DEMO-1', phone: null },
      embassy: { name: 'Consulate of Demo', phone: '+1 555 0100', address: null },
    })
  })

  it('a row whose deletion is pending is not brought back by a pull', async () => {
    await outbox.enqueue({
      tripId: 't1',
      kind: 'task.delete',
      payload: { entity: 'task', op: 'delete', id: 'k1', changes: {}, changedAt: TASK.updatedAt },
    })
    api.queuePullChanges({ table: 'tasks', row: TASK })

    await sync.pull()

    expect(await db.tasks.get('k1')).toBeUndefined()
  })

  it('the shares of an expense whose new split is pending are left alone by a pull', async () => {
    const mine = {
      id: 's-new',
      tripId: 't1',
      expenseId: 'x1',
      travellerId: 'v1',
      shareMinor: 1250,
      updatedAt: 'x',
    }
    await db.expenseShares.put(mine)
    await db.expenseShares.put({ ...mine, id: 's-old', travellerId: 'v2', shareMinor: 600 })
    await outbox.enqueue({
      tripId: 't1',
      kind: 'expense.upsert',
      payload: {
        entity: 'expense',
        op: 'upsert',
        id: 'x1',
        changes: { shares: [{ id: 's-new', travellerId: 'v1', shareMinor: 1250 }] },
        changedAt: '2026-11-07T12:00:00.000Z',
      },
    })
    api.queuePullChanges(
      { table: 'expenseShares', row: { ...mine, id: 's-other', travellerId: 'v3' } },
      { table: 'expenseShares', row: { id: 's-old' }, deleted: true },
      { table: 'expenseShares', row: { ...mine, id: 's-elsewhere', expenseId: 'x2' } }
    )

    await sync.pull()

    const ids = (await db.expenseShares.toArray()).map((row) => row.id).sort()
    expect(ids).toEqual(['s-elsewhere', 's-new', 's-old'])
  })

  describe('the shares of a pushed split', () => {
    const share = (id: string, travellerId: string, shareMinor: number) => ({
      id,
      tripId: 't1',
      expenseId: 'x1',
      travellerId,
      shareMinor,
      updatedAt: '2026-11-07T12:00:00.000Z',
    })
    const SERVER = [share('s-a', 'v1', 600), share('s-b', 'v2', 650)]

    async function queueMySplit() {
      await db.expenses.put(EXPENSE)
      await db.expenseShares.put(share('s-mine', 'v3', 1250))
      return outbox.enqueue({
        tripId: 't1',
        kind: 'expense.upsert',
        payload: {
          entity: 'expense',
          op: 'upsert',
          id: 'x1',
          changes: { shares: [{ id: 's-mine', travellerId: 'v3', shareMinor: 1250 }] },
          changedAt: '2026-11-07T12:00:00.000Z',
        },
      })
    }
    const stored = async () =>
      (await db.expenseShares.where('expenseId').equals('x1').toArray())
        .map((row) => [row.id, row.travellerId, row.shareMinor])
        .sort()

    it('a split that loses last-write-wins gives way to the server shares', async () => {
      const entry = await queueMySplit()
      api.conflictNext(entry.id, { table: 'expenses', row: SERVER_EXPENSE })
      api.sharesNext(entry.id, 'x1', SERVER)

      await sync.push()

      expect(await stored()).toEqual([
        ['s-a', 'v1', 600],
        ['s-b', 'v2', 650],
      ])
    })

    it('an applied split takes the rows the server stored', async () => {
      const entry = await queueMySplit()
      api.sharesNext(entry.id, 'x1', [{ ...share('s-mine', 'v3', 1250), updatedAt: 'server' }])

      await sync.push()

      const [row] = await db.expenseShares.where('expenseId').equals('x1').toArray()
      expect(row).toMatchObject({ id: 's-mine', updatedAt: 'server' })
      expect(row?.syncState).toBeUndefined()
    })

    it('a newer split still in the outbox keeps the device shares', async () => {
      const entry = await queueMySplit()
      await outbox.enqueue({
        tripId: 't1',
        kind: 'expense.upsert',
        payload: {
          entity: 'expense',
          op: 'upsert',
          id: 'x1',
          changes: { shares: [{ id: 's-mine', travellerId: 'v3', shareMinor: 1250 }] },
          changedAt: '2026-11-07T12:01:00.000Z',
        },
      })
      api.sharesNext(entry.id, 'x1', SERVER)

      await sync.push()

      expect((await stored()).map(([id]) => id)).toContain('s-mine')
    })
  })

  it('drops the trips the server no longer lists, with their rows', async () => {
    await db.trips.bulkPut([
      {
        id: 't1',
        name: 'Kept',
        startDate: '2027-01-01',
        endDate: '2027-01-02',
        baseCurrency: 'EUR',
        updatedAt: 'x',
      },
      {
        id: 't2',
        name: 'Left',
        startDate: '2027-01-01',
        endDate: '2027-01-02',
        baseCurrency: 'EUR',
        updatedAt: 'x',
      },
    ])
    await db.tasks.bulkPut([TASK, { ...TASK, id: 'k2', tripId: 't2' }])
    api.queuePullTripIds(['t1'])

    await sync.pull()

    expect((await db.trips.toArray()).map((trip) => trip.id)).toEqual(['t1'])
    expect((await db.tasks.toArray()).map((task) => task.id)).toEqual(['k1'])
  })

  it('a trip the server no longer lists takes its cached assistant conversations along', async () => {
    const conversation = {
      tripId: 't2',
      title: null,
      createdAt: 'x',
      updatedAt: 'x',
      messages: null,
      actions: null,
    }
    await db.trips.put({
      id: 't2',
      name: 'Left',
      startDate: '2027-01-01',
      endDate: '2027-01-02',
      baseCurrency: 'EUR',
      updatedAt: 'x',
    })
    await db.aiConversations.bulkPut([
      { ...conversation, id: 'c1', tripId: 't1' },
      { ...conversation, id: 'c2' },
    ])
    api.queuePullTripIds(['t1'])

    await sync.pull()

    expect((await db.aiConversations.toArray()).map((row) => row.id)).toEqual(['c1'])
  })

  it('an expired cursor clears the copy, keeps the outbox and pulls from scratch', async () => {
    await meta.set(META_CURSOR, 'stale')
    await meta.set(META_SYNCED_ENTITIES, syncedEntitiesKey())
    await db.tasks.put(TASK)
    const queued = await outbox.enqueue({ tripId: 't1', kind: 'task.upsert', payload: {} })
    api.failNextPullWith(new SyncCursorExpired())
    api.queuePullChanges({ table: 'tasks', row: { ...TASK, id: 'k9' } })

    await sync.pull()

    expect(api.calls).toEqual([
      { kind: 'pull', cursor: 'stale' },
      { kind: 'pull', cursor: null },
    ])
    expect((await db.tasks.toArray()).map((task) => task.id)).toEqual(['k9'])
    expect(await db.outbox.get(queued.id)).toBeDefined()
    expect(await meta.get(META_CURSOR)).toBe('fake-1')
  })

  it('stays quiet while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })

    sync.start()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(api.calls).toEqual([])
  })
  it('pull applies changes and advances the cursor', async () => {
    clock.now = '2026-11-07T13:14:15.000Z'
    await db.events.put(toEventRecord(blankEvent({ id: 'old', tripId: 'trip-1', title: 'Old' })))
    api.queuePullChanges(
      { table: 'stops', row: toStopRecord(blankStop({ id: 's1' })) },
      {
        table: 'events',
        row: toEventRecord(blankEvent({ id: 'e1', tripId: 'trip-1', title: 'Fly' })),
      },
      { table: 'events', row: { id: 'old' }, deleted: true }
    )

    await sync.pull()

    expect(api.calls).toEqual([{ kind: 'pull', cursor: null }])
    expect(await db.stops.get('s1')).toMatchObject({ name: 'Port Vellmar' })
    expect(await db.events.get('e1')).toMatchObject({ title: 'Fly' })
    expect(await db.events.get('old')).toBeUndefined()
    expect(await meta.get(META_CURSOR)).toBe('fake-1')
    expect(await meta.get(META_LAST_PULL_AT)).toBe('2026-11-07T13:14:15.000Z')

    await sync.pull()
    expect(api.calls[1]).toEqual({ kind: 'pull', cursor: 'fake-1' })
  })

  it('expired cursor wipes the cache but keeps the outbox and the rows it still changes', async () => {
    await meta.set(META_CURSOR, 'stale-cursor')
    await meta.set(META_SYNCED_ENTITIES, syncedEntitiesKey())
    await db.events.put(toEventRecord(blankEvent({ id: 'cached', tripId: 'trip-1' })))
    const mine = toEventRecord(blankEvent({ id: 'mine', tripId: 'trip-1', title: 'Mine' }))
    await db.events.put({ ...mine, syncState: 'pending' })
    const queued = await outbox.enqueue({
      tripId: 'trip-1',
      kind: 'event.upsert',
      payload: {
        entity: 'event',
        op: 'upsert',
        id: 'mine',
        changes: { title: 'Mine' },
        changedAt: clock.now,
      },
    })
    api.failNextPullWith(new SyncCursorExpired())
    api.queuePullChanges({
      table: 'events',
      row: toEventRecord(blankEvent({ id: 'fresh', tripId: 'trip-1' })),
    })

    await sync.pull()

    expect(api.calls).toEqual([
      { kind: 'pull', cursor: 'stale-cursor' },
      { kind: 'pull', cursor: null },
    ])
    expect(await db.events.get('cached')).toBeUndefined()
    expect(await db.events.get('fresh')).toBeDefined()
    expect(await db.events.get('mine')).toMatchObject({ title: 'Mine', syncState: 'pending' })
    expect(await db.outbox.get(queued.id)).toMatchObject({ state: 'pending' })
    expect(await meta.get(META_CURSOR)).toBe('fake-1')
  })

  it('rejected mutation stays visible as failed', async () => {
    await db.events.put({
      ...toEventRecord(blankEvent({ id: 'e1', tripId: 'trip-1', title: 'Harbour walk' })),
      syncState: 'pending',
    })
    const queued = await outbox.enqueue({
      tripId: 'trip-1',
      kind: 'event.upsert',
      payload: {
        entity: 'event',
        op: 'upsert',
        id: 'e1',
        changes: { title: 'Harbour walk' },
        changedAt: clock.now,
      },
    })
    api.rejectNext(queued.id, 'No such time')

    await sync.push()

    expect(await db.outbox.get(queued.id)).toMatchObject({ state: 'failed', error: 'No such time' })
    expect(await db.events.get('e1')).toMatchObject({ title: 'Harbour walk', syncState: 'failed' })
    await vi.waitFor(() => expect(outbox.failedCount()).toBe(1))
  })

  it('a pull leaves the values of a refused change on the device until the person decides', async () => {
    await db.tasks.put({ ...TASK, title: 'Mine', syncState: 'pending' })
    const queued = await outbox.enqueueMutation(db, 't1', {
      entity: 'task',
      op: 'upsert',
      id: 'k1',
      changes: { title: 'Mine' },
      changedAt: clock.now,
    })
    api.rejectNext(queued.id, 'Too long')
    await sync.push()
    api.queuePullChanges({
      table: 'tasks',
      row: { ...TASK, title: 'Theirs', notes: 'Added by a partner' },
    })

    await sync.pull()

    expect(await db.tasks.get('k1')).toMatchObject({
      title: 'Mine',
      notes: 'Added by a partner',
      syncState: 'failed',
    })
  })

  it('a conflict on one change keeps the fields of another still waiting on the same row', async () => {
    await db.tasks.put({ ...TASK, title: 'Mine', notes: 'Mine too', syncState: 'pending' })
    const change = { entity: 'task', op: 'upsert', id: 'k1', changedAt: clock.now } as const
    const title = await outbox.enqueueMutation(db, 't1', { ...change, changes: { title: 'Mine' } })
    const notes = await outbox.enqueueMutation(db, 't1', {
      ...change,
      changes: { notes: 'Mine too' },
    })
    api.conflictNext(title.id, { table: 'tasks', row: { ...TASK, title: 'Theirs' } })
    api.rejectNext(notes.id, 'Too long')

    await sync.push()

    expect(await db.tasks.get('k1')).toMatchObject({
      title: 'Theirs',
      notes: 'Mine too',
      syncState: 'failed',
    })
  })

  it('a push asked for while one is ending sends what was queued meanwhile', async () => {
    await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
    const pull = api.pull.bind(api)
    let late: { id: string } | undefined
    vi.spyOn(api, 'pull').mockImplementationOnce(async (cursor) => {
      // The outbox is already drained; the closing pull is in flight.
      late = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
      void sync.push()
      return pull(cursor)
    })

    await sync.push()

    expect(api.pushedIds()).toContain(late?.id)
    expect(await db.outbox.count()).toBe(0)
  })

  describe('never loses a change', () => {
    const edit = (changes: Record<string, unknown>, id = 'k1') =>
      ({ entity: 'task', op: 'upsert', id, changes, changedAt: clock.now }) as const

    async function refused(changes: Record<string, unknown>) {
      const entry = await outbox.enqueueMutation(db, 't1', edit(changes))
      await outbox.markSyncing(entry.id)
      await outbox.reject(entry.id, 'Too long')
      return entry
    }

    /** As the app left it before accepted changes took their fields off the older refused ones. */
    async function refusedByAnEarlierVersion(changes: Record<string, unknown>) {
      const { id } = await refused(changes)
      await db.outbox.update(id, { supersedes: undefined })
    }

    it('on boot a refused change of an earlier version never covers what the server took later', async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
      const fixed = { ...TASK, title: 'Fixed', updatedAt: '2026-11-07T12:30:00.000Z' }
      await db.tasks.put(fixed)
      await refusedByAnEarlierVersion({ title: 'Bad' })

      sync.start()

      await vi.waitFor(async () =>
        expect(await db.tasks.get('k1')).toEqual({ ...fixed, syncState: 'failed' })
      )
      expect(await db.outbox.count()).toBe(1)
    })

    it('nor does a pull: the newer row of the server shows', async () => {
      await db.tasks.put({ ...TASK, title: 'Bad', syncState: 'failed' })
      await refusedByAnEarlierVersion({ title: 'Bad' })
      const fixed = { ...TASK, title: 'Fixed', updatedAt: '2026-11-07T12:30:00.000Z' }
      api.queuePullChanges({ table: 'tasks', row: fixed })

      await sync.pull()

      expect(await db.tasks.get('k1')).toEqual({ ...fixed, syncState: 'failed' })
    })

    it('a newer row that only changed another field keeps the refused value of this version', async () => {
      await db.tasks.put({ ...TASK, title: 'Mine', syncState: 'failed' })
      await refused({ title: 'Mine' })
      const theirs = { ...TASK, notes: 'Theirs', updatedAt: '2026-11-07T12:30:00.000Z' }
      api.queuePullChanges({ table: 'tasks', row: theirs })

      await sync.pull()

      expect(await db.tasks.get('k1')).toEqual({ ...theirs, title: 'Mine', syncState: 'failed' })
    })

    it("after a 410 the refused values come back over the server's row", async () => {
      await db.tasks.put({ ...TASK, title: 'Mine', syncState: 'failed' })
      await refused({ title: 'Mine' })
      api.failNextPullWith(new SyncCursorExpired())
      api.queuePullChanges({ table: 'tasks', row: { ...TASK, title: 'Server', notes: 'Server' } })

      await sync.pull()

      expect(await db.tasks.get('k1')).toMatchObject({
        title: 'Mine',
        notes: 'Server',
        syncState: 'failed',
      })
    })

    it("on boot a refused change shows again over a row an earlier version filled with the server's", async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
      await db.tasks.put({ ...TASK, title: 'Server' })
      await refusedByAnEarlierVersion({ title: 'Mine' })

      sync.start()

      await vi.waitFor(async () =>
        expect(await db.tasks.get('k1')).toMatchObject({ title: 'Mine', syncState: 'failed' })
      )
    })

    it('a parent with no answer holds back its child, though a push was asked for meanwhile', async () => {
      const event = await outbox.enqueueMutation(db, 't1', {
        entity: 'event',
        op: 'upsert',
        id: 'e1',
        changes: { kind: 'flight', title: 'Flight' },
        changedAt: clock.now,
      })
      clock.advance(1)
      const leg = await outbox.enqueueMutation(db, 't1', {
        entity: 'segment',
        op: 'upsert',
        id: 'g1',
        changes: { eventId: 'e1', position: 1 },
        changedAt: clock.now,
      })
      const push = api.push.bind(api)
      vi.spyOn(api, 'push').mockImplementationOnce(async (entries) => {
        void sync.push()
        api.failNextPushWith(new TypeError('Failed to fetch'))
        return push(entries)
      })

      await sync.push()
      await sync.push()

      expect(api.pushedIds()).toEqual([event.id])
      clock.advance(60_000)
      await sync.push()
      expect(api.pushedIds()).toEqual([event.id, event.id, leg.id])
    })

    it('a change that never gets an answer stops holding its trip, but not what depends on it', async () => {
      const add = (
        entity: 'event' | 'segment' | 'seat' | 'expense',
        id: string,
        changes: object
      ) => {
        clock.advance(1)
        return outbox.enqueueMutation(db, 't1', {
          entity,
          op: 'upsert',
          id,
          changes: { ...changes },
          changedAt: clock.now,
        })
      }
      const bad = await add('event', 'e1', { kind: 'flight', title: 'Flight' })
      const leg = await add('segment', 'g1', { eventId: 'e1' })
      const seat = await add('seat', 's1', { segmentId: 'g1' })
      const edit = await add('seat', 's1', { seat: '1A' })
      const other = await add('event', 'e2', { kind: 'tour', title: 'Tour' })
      const push = api.push.bind(api)
      const answers = vi.spyOn(api, 'push').mockImplementation(async (entries) => {
        if (entries[0]?.id === bad.id) api.failNextPushWith(new TypeError('500'))
        return push(entries)
      })

      for (let round = 0; round < 30; round += 1) {
        await sync.push()
        // As the wake does it: the next push comes when a backoff ends.
        clock.advance(60_000)
      }

      const sent = api.pushedIds()
      expect(sent.filter((id) => id === other.id)).toHaveLength(1)
      expect(sent.indexOf(other.id)).toBeLessThanOrEqual(5)
      expect(sent.filter((id) => id !== bad.id)).toEqual([other.id])

      answers.mockRestore()
      await sync.push()
      expect(api.pushedIds().slice(-4)).toEqual([bad.id, leg.id, seat.id, edit.id])
      expect(await db.outbox.count()).toBe(0)
    })

    it('an accepted change is settled at once, before any pull', async () => {
      await db.tasks.put({ ...TASK, title: 'Mine', syncState: 'pending' })
      await outbox.enqueueMutation(db, 't1', edit({ title: 'Mine' }))
      api.failNextPullWith(new TypeError('Failed to fetch'))

      await sync.push()

      const row = await db.tasks.get('k1')
      expect(row?.title).toBe('Mine')
      expect(row?.syncState).toBeUndefined()
    })

    it('a pulled expense keeps the base amount of the server when its own amount did not change', async () => {
      const server = expenseRecord({
        id: 'x1',
        tripId: 't1',
        amountMinor: 3500,
        currency: 'THB',
        fxRate: '0.026',
        fxSource: 'frankfurter',
        fxRateDate: EXPENSE.spentOn,
        baseAmountMinor: 91,
      })
      const changes = { amountMinor: 3500, fxRate: null, fxSource: null, fxRateDate: null }
      await db.expenses.put({ ...server, ...changes, baseAmountMinor: null, syncState: 'pending' })
      await outbox.enqueueMutation(db, 't1', {
        entity: 'expense',
        op: 'upsert',
        id: 'x1',
        changes,
        changedAt: clock.now,
      })
      api.queuePullChanges({ table: 'expenses', row: server })

      await sync.pull()

      expect(await db.expenses.get('x1')).toEqual({ ...server, syncState: 'pending' })
    })

    it('a pull in flight while the cursor is cleared neither writes nor brings it back', async () => {
      await meta.set(META_CURSOR, 'fake-0')
      await meta.set(META_SYNCED_ENTITIES, syncedEntitiesKey())
      const pull = api.pull.bind(api)
      vi.spyOn(api, 'pull').mockImplementationOnce(async (cursor) => {
        await db.meta.delete(META_CURSOR)
        return pull(cursor)
      })

      api.queuePullChanges({ table: 'tasks', row: { ...TASK, title: 'Too old' } })

      await sync.pull()

      expect(await meta.get(META_CURSOR)).toBeUndefined()
      expect(await db.tasks.count()).toBe(0)
    })

    /** The first pull asked answers last: `meanwhile` runs while its answer travels. */
    function slowPull(meanwhile: () => Promise<unknown>) {
      const pull = api.pull.bind(api)
      vi.spyOn(api, 'pull').mockImplementationOnce(async (cursor) => {
        const answer = await pull(cursor)
        await meanwhile()
        return answer
      })
    }

    it('a slow pull never writes its older rows over those of a faster one', async () => {
      await sync.pull()
      const newer = { ...TASK, title: 'Second version' }
      api.queuePullChanges(
        { table: 'tasks', row: { ...TASK, title: 'First version' } },
        { table: 'tasks', row: { ...TASK, id: 'gone' } }
      )
      slowPull(async () => {
        api.queuePullChanges({ table: 'tasks', row: newer }, {
          table: 'tasks',
          row: { id: 'gone' },
          deleted: true,
        } as never)
        await sync.pull()
      })

      await sync.pull()

      expect(await db.tasks.toArray()).toEqual([newer])
      // It asked again from where the faster one left the cursor.
      expect(api.calls.at(-1)).toEqual({ kind: 'pull', cursor: 'fake-3' })
      expect(await meta.get(META_CURSOR)).toBe('fake-4')
    })

    it('a pull that keeps losing the race gives up instead of spinning', async () => {
      let moves = 0
      const pull = api.pull.bind(api)
      vi.spyOn(api, 'pull').mockImplementation(async (cursor) => {
        const answer = await pull(cursor)
        await meta.set(META_CURSOR, `theirs-${(moves += 1)}`)
        return answer
      })

      await expect(sync.pull()).rejects.toThrow('Other pulls kept moving the cursor')

      expect(api.calls.length).toBeLessThanOrEqual(5)
      expect(await meta.get(META_CURSOR)).toBe(`theirs-${moves}`)
    })

    it('a refused split stays on the device with its expense until the person decides', async () => {
      const mine = { id: 's-mine', travellerId: 'v3', shareMinor: 1250 }
      const rest = { tripId: 't1', expenseId: 'x1', updatedAt: clock.now }
      await db.expenses.put(EXPENSE)
      await db.expenseShares.put({ ...mine, ...rest })
      const entry = await outbox.enqueueMutation(db, 't1', {
        entity: 'expense',
        op: 'upsert',
        id: 'x1',
        changes: { amountMinor: 1250, shares: [mine] },
        changedAt: clock.now,
      })
      api.rejectNext(entry.id, 'Not now')
      api.sharesNext(entry.id, 'x1', [{ ...mine, ...rest, id: 's-server', travellerId: 'v1' }])

      await sync.push()

      expect((await db.expenseShares.toArray()).map((share) => share.id)).toEqual(['s-mine'])
    })

    it('a refused new row survives a 410: the server never had it', async () => {
      await db.tasks.put({ ...TASK, syncState: 'failed' })
      await db.tasks.put({ ...TASK, id: 'settled' })
      await refused({ title: TASK.title })
      api.failNextPullWith(new SyncCursorExpired())

      await sync.pull()

      expect((await db.tasks.toArray()).map((task) => task.id)).toEqual(['k1'])
    })

    it('a new expense waiting to go survives a 410 with its split, in its trip', async () => {
      const split = { tripId: 't1', travellerId: 'v1', shareMinor: 1250, updatedAt: clock.now }
      await db.trips.put({ ...DEMO_TRIP_RECORD, id: 't1' })
      await db.expenses.bulkPut([EXPENSE, { ...SERVER_EXPENSE, id: 'x2' }])
      await db.expenseShares.bulkPut([
        { ...split, id: 's1', expenseId: 'x1' },
        { ...split, id: 's2', expenseId: 'x2' },
      ])
      await outbox.enqueueMutation(db, 't1', {
        entity: 'expense',
        op: 'upsert',
        id: 'x1',
        changes: { amountMinor: 1250, shares: [{ id: 's1', travellerId: 'v1', shareMinor: 1250 }] },
        changedAt: clock.now,
      })
      await outbox.enqueueMutation(db, 't1', {
        ...edit({ description: 'Dinner' }, 'x2'),
        entity: 'expense',
      })
      api.failNextPullWith(new SyncCursorExpired())

      await sync.pull()

      expect((await db.expenses.toArray()).map((row) => row.id)).toEqual(['x1', 'x2'])
      // The split of the other one is the server's: the pull brings it.
      expect((await db.expenseShares.toArray()).map((share) => share.id)).toEqual(['s1'])

      // Out of the trip meanwhile: what was kept leaves with it.
      api.queuePullTripIds(['t2'])
      await sync.pull()
      expect(await db.expenses.count()).toBe(0)
    })

    it('a 410 answered to the account that was here before clears nothing of the next one', async () => {
      await meta.set(META_DEVICE_USER, 'before')
      await db.tasks.put(TASK)
      vi.spyOn(api, 'pull').mockImplementationOnce(async () => {
        await db.meta.put({ key: META_DEVICE_USER, value: 'after' })
        await db.meta.put({ key: META_CURSOR, value: 'theirs' })
        throw new SyncCursorExpired()
      })

      await sync.pull()

      expect(await db.tasks.get('k1')).toEqual(TASK)
      expect(await meta.get(META_CURSOR)).toBe('theirs')
      expect(api.calls).toEqual([])
    })

    it('a deletion the server accepts takes the older refused changes of the row along', async () => {
      await refused({ title: 'Mine' })
      const other = await outbox.enqueueMutation(db, 't1', edit({ title: 'Other row' }, 'k2'))
      await outbox.markSyncing(other.id)
      await outbox.reject(other.id, 'Too long')
      clock.advance(1)
      await outbox.enqueueMutation(db, 't1', { ...edit({}), op: 'delete' })

      await sync.push()

      expect((await db.outbox.toArray()).map((entry) => entry.id)).toEqual([other.id])
    })

    it('an accepted deletion of an event takes the refused changes of its legs and seats along', async () => {
      const content = TestBed.inject(TripContentStore)
      vi.spyOn(sync, 'requestPush').mockImplementation(() => undefined)
      const write = async (
        entity: 'event' | 'segment' | 'seat' | 'task',
        id: string,
        changes: object
      ) => {
        const entry = await outbox.enqueueMutation(db, 't1', {
          entity,
          op: 'upsert',
          id,
          changes: { ...changes },
          changedAt: clock.now,
        })
        await outbox.markSyncing(entry.id)
        await outbox.reject(entry.id, 'No')
        return entry.id
      }
      await db.events.put(toEventRecord(blankEvent({ id: 'e1', tripId: 't1' })))
      for (const [leg, eventId] of [
        ['g1', 'e1'],
        ['g2', 'e2'],
      ]) {
        await db.segments.put(toSegmentRecord(blankSegment({ id: leg, tripId: 't1', eventId })))
        await db.seats.put(
          toSeatRecord(blankSeat({ id: `s-${leg}`, tripId: 't1', segmentId: leg }))
        )
      }
      // Edits: nothing in them names the event.
      await write('segment', 'g1', { carrier: 'Demo Air' })
      await write('seat', 's-g1', { seat: '1A' })
      const kept = [
        await write('segment', 'g2', { carrier: 'Demo Air' }),
        await write('seat', 's-g2', { seat: '1B' }),
        await write('task', 'k1', { title: 'Other' }),
      ]

      const { undo } = await content.removeWithUndo({ tripId: 't1', entity: 'event', id: 'e1' }, 1)
      void undo
      await vi.waitFor(async () =>
        expect(await db.outbox.where('state').equals('pending').count()).toBe(1)
      )
      expect(await db.outbox.count()).toBe(6)
      await sync.push()

      expect((await db.outbox.toArray()).map((entry) => entry.id).sort()).toEqual(kept.sort())
    })

    it('an accepted deletion of an event takes the stuck changes of its legs and seats along, and no others', async () => {
      const content = TestBed.inject(TripContentStore)
      vi.spyOn(sync, 'requestPush').mockImplementation(() => undefined)
      const kept: string[] = []
      for (const [leg, eventId] of [
        ['g1', 'e1'],
        ['g2', 'e2'],
      ]) {
        await db.events.put(toEventRecord(blankEvent({ id: eventId, tripId: 't1' })))
        await db.segments.put(toSegmentRecord(blankSegment({ id: leg, tripId: 't1', eventId })))
        await db.seats.put(
          toSeatRecord(blankSeat({ id: `s-${leg}`, tripId: 't1', segmentId: leg }))
        )
        const stuck = await outbox.enqueueMutation(db, 't1', {
          entity: 'segment',
          op: 'upsert',
          id: leg,
          changes: { carrier: 'Demo Air' },
          changedAt: clock.now,
        })
        await db.outbox.update(stuck.id, {
          attempts: 5,
          nextAttemptAt: '2026-11-07T12:01:00.000Z',
        })
        // Held back by its leg.
        const held = await outbox.enqueueMutation(db, 't1', {
          entity: 'seat',
          op: 'upsert',
          id: `s-${leg}`,
          changes: { segmentId: leg, seat: '1A' },
          changedAt: clock.now,
        })
        if (eventId === 'e2') kept.push(stuck.id, held.id)
      }
      clock.advance(1)
      await content.remove({ tripId: 't1', entity: 'event', id: 'e1' })
      const deletion = (await db.outbox.toArray()).find((entry) => entry.kind === 'event.delete')!

      await sync.push()

      expect(api.pushedIds()).toEqual([deletion.id])
      expect((await db.outbox.toArray()).map((entry) => entry.id).sort()).toEqual(kept.sort())
    })

    it('a deletion the server refuses drops no change of the legs', async () => {
      const content = TestBed.inject(TripContentStore)
      vi.spyOn(sync, 'requestPush').mockImplementation(() => undefined)
      await db.events.put(toEventRecord(blankEvent({ id: 'e1', tripId: 't1' })))
      await db.segments.put(
        toSegmentRecord(blankSegment({ id: 'g1', tripId: 't1', eventId: 'e1' }))
      )
      const stuck = await outbox.enqueueMutation(db, 't1', {
        entity: 'segment',
        op: 'upsert',
        id: 'g1',
        changes: { carrier: 'Demo Air' },
        changedAt: clock.now,
      })
      await db.outbox.update(stuck.id, { attempts: 5, nextAttemptAt: '2026-11-07T12:01:00.000Z' })
      clock.advance(1)
      await content.remove({ tripId: 't1', entity: 'event', id: 'e1' })
      const deletion = (await db.outbox.toArray()).find((entry) => entry.kind === 'event.delete')!
      api.rejectNext(deletion.id, 'No')

      await sync.push()

      expect(await db.outbox.get(stuck.id)).toMatchObject({ state: 'pending' })
      expect(await db.outbox.get(deletion.id)).toMatchObject({ state: 'failed' })
    })

    it('a refused creation asked for again while the deletion of its row travels never goes after it', async () => {
      const creation = await outbox.enqueueMutation(db, 't1', edit({ title: 'Mine' }))
      await outbox.markSyncing(creation.id)
      await outbox.reject(creation.id, 'Too old')
      clock.advance(1)
      const deletion = await outbox.enqueueMutation(db, 't1', { ...edit({}), op: 'delete' })
      const push = api.push.bind(api)
      vi.spyOn(api, 'push').mockImplementationOnce(async (entries) => {
        await outbox.retry(creation.id)
        return push(entries)
      })

      await sync.push()

      expect(api.pushedIds()).toEqual([deletion.id])
      expect(await db.outbox.count()).toBe(0)
    })

    it('an accepted deletion leaves no row on the device and shows no notice', async () => {
      await db.tasks.put(TASK)
      await outbox.enqueueMutation(db, 't1', { ...edit({}), op: 'delete' })

      await sync.push()

      expect(await db.tasks.get('k1')).toBeUndefined()
      expect(await db.outbox.count()).toBe(0)
      expect(notifier.conflicts).toBe(0)
    })

    it('a push asked for at any moment while another ends still sends its change', async () => {
      for (let turns = 0; turns < 40; turns += 1) {
        await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
        let late: Promise<void> | undefined
        // The closing pull fails: from there to the end of the push there are only microtasks.
        vi.spyOn(api, 'pull').mockImplementationOnce(async () => {
          await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
          late = (async () => {
            for (let turn = 0; turn < turns; turn += 1) {
              await Promise.resolve()
            }
            await sync.push()
          })()
          throw new TypeError('Failed to fetch')
        })

        await sync.push()
        await late

        expect(await db.outbox.count(), `${turns} microtasks in`).toBe(0)
      }
    })
  })
})

@Component({ template: '' })
class Page {}

describe('SyncService and the session', () => {
  const TOGGLE = { tripId: 't1', kind: 'task.toggle', payload: {} }
  const UNAUTHORIZED = new ApiFailure({ kind: 'http', status: 401, message: 'Unauthorized' })

  let db: MonkiTripsDb
  let api: FakeSyncApi
  let clock: TestClock
  let server: FakeSessionApi
  let sync: SyncService
  let outbox: OutboxStore
  let session: SessionStore

  beforeEach(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    api = new FakeSyncApi()
    clock = new TestClock()
    server = new FakeSessionApi()
    server.loginAs = FAKE_SESSION_USER
    TestBed.configureTestingModule({
      providers: [
        ...provideOfflineTesting({ db, api, clock }),
        { provide: SESSION_API, useValue: server },
        provideRouter([
          { path: 'login', component: Page },
          { path: 'trips', component: Page },
        ]),
      ],
    })
    sync = TestBed.inject(SyncService)
    outbox = TestBed.inject(OutboxStore)
    session = TestBed.inject(SessionStore)
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  function signIn() {
    return session.login({ email: FAKE_SESSION_USER.email, password: 'synthetic' })
  }

  function goOffline() {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
  }

  function goOnline() {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
  }

  async function idle() {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await vi.waitFor(() => expect(sync.syncing()).toBe(false))
  }

  /** Everything that makes a running app sync. */
  async function pullEveryTrigger() {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    goOffline()
    TestBed.tick()
    goOnline()
    TestBed.tick()
    vi.advanceTimersByTime(5 * 60 * 1000)
    sync.requestSync()
    sync.requestPush()
    await idle()
  }

  it('before the session is known no trigger reaches the server', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    await outbox.enqueue(TOGGLE)
    sync.start()

    await pullEveryTrigger()

    expect(api.calls).toEqual([])
    expect(await db.outbox.count()).toBe(1)
  })

  it('signed out, no trigger reaches the server and nothing leaves the outbox', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    server.user = null
    await session.restore()
    expect(session.state()).toBe('anonymous')
    await outbox.enqueue(TOGGLE)
    sync.start()

    await pullEveryTrigger()
    await sync.push()
    await expect(sync.pull()).rejects.toThrow('Nobody is signed in')

    expect(api.calls).toEqual([])
    expect(await db.outbox.toArray()).toMatchObject([{ state: 'pending', attempts: 0 }])
  })

  it('signing in pulls, and sends what waited', async () => {
    server.user = null
    await session.restore()
    sync.start()
    const queued = await outbox.enqueue(TOGGLE)
    await idle()
    expect(api.calls).toEqual([])

    await signIn()

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    expect(api.calls[0]).toEqual({ kind: 'pull', cursor: null })
    expect(api.pushedIds()).toEqual([queued.id])
  })

  it('a change of the profile is not a sign-in: nothing syncs again', async () => {
    await signIn()
    sync.start()
    await vi.waitFor(() => expect(api.calls).toHaveLength(1))
    await idle()

    await session.setUser({ ...FAKE_SESSION_USER, displayName: 'Renamed' })
    TestBed.tick()
    await idle()

    expect(api.calls).toHaveLength(1)
  })

  it('signing out stops every trigger', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    await signIn()
    sync.start()
    await vi.waitFor(() => expect(api.calls).toHaveLength(1))
    await idle()

    await session.signOut()
    await pullEveryTrigger()

    expect(api.calls).toHaveLength(1)
  })

  it('a session that expires half way stops the outbox; the same account sends the rest', async () => {
    await signIn()
    const first = await outbox.enqueue(TOGGLE)
    const second = await outbox.enqueue(TOGGLE)
    const push = api.push.bind(api)
    vi.spyOn(api, 'push').mockImplementationOnce(async (mutations) => {
      const answer = await push(mutations)
      await session.expire('/trips')
      return answer
    })
    sync.start()
    await vi.waitFor(() => expect(session.state()).toBe('anonymous'))
    await idle()

    expect(api.pushedIds()).toEqual([first.id])
    expect(await db.outbox.toArray()).toMatchObject([{ id: second.id, state: 'pending' }])

    await signIn()

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    expect(api.pushedIds()).toEqual([first.id, second.id])
  })

  describe('a request the server answers 401', () => {
    const NEW_SESSION = { ...FAKE_SESSION_USER }

    async function signedInAndIdle() {
      await TestBed.inject(Router).navigateByUrl('/trips')
      await signIn()
      sync.start()
      await vi.waitFor(() => expect(api.calls).toHaveLength(1))
      await idle()
    }

    const url = () => TestBed.inject(Router).url

    it('on a push: asks to sign in, keeps the change, and sends it after the sign-in', async () => {
      await signedInAndIdle()
      const queued = await outbox.enqueue(TOGGLE)
      api.failNextPushWith(UNAUTHORIZED)

      sync.requestPush()

      await vi.waitFor(() => expect(url()).toBe('/login?returnUrl=%2Ftrips'))
      await idle()
      expect(session.state()).toBe('anonymous')
      expect(await db.outbox.get(queued.id)).toMatchObject({ state: 'pending' })

      server.loginAs = NEW_SESSION
      await signIn()

      await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
      expect(api.pushedIds()).toEqual([queued.id, queued.id])
    })

    it('on a pull: asks to sign in too', async () => {
      await signedInAndIdle()
      const queued = await outbox.enqueue(TOGGLE)
      api.failNextPullWith(UNAUTHORIZED)

      sync.requestSync()

      await vi.waitFor(() => expect(url()).toBe('/login?returnUrl=%2Ftrips'))
      expect(api.pushedIds()).toEqual([])
      expect(await db.outbox.get(queued.id)).toMatchObject({ state: 'pending', attempts: 0 })
    })

    it('on a pull whose session a newer one replaced meanwhile: that sync sends nothing', async () => {
      await signedInAndIdle()
      const queued = await outbox.enqueue(TOGGLE)
      vi.spyOn(api, 'pull').mockImplementationOnce(async () => {
        await session.expire('/trips')
        await signIn()
        throw UNAUTHORIZED
      })

      await expect(sync.syncNow()).rejects.toBe(UNAUTHORIZED)

      expect(api.pushedIds()).toEqual([])
      expect(await db.outbox.get(queued.id)).toEqual(queued)
    })

    it('a pull that fails while the session ends is followed by no push', async () => {
      await signedInAndIdle()
      const queued = await outbox.enqueue(TOGGLE)
      const noAnswer = new TypeError('Failed to fetch')
      vi.spyOn(api, 'pull').mockImplementationOnce(async () => {
        await session.expire('/trips')
        throw noAnswer
      })

      await expect(sync.syncNow()).rejects.toBe(noAnswer)

      expect(api.pushedIds()).toEqual([])
      expect(await db.outbox.get(queued.id)).toEqual(queued)
    })

    it('on a push refused for its stale CSRF token, as an expired session is: the pull that renews it asks', async () => {
      await signedInAndIdle()
      await outbox.enqueue(TOGGLE)
      api.failNextPushWith(
        new ApiFailure({ kind: 'http', status: 403, code: 'E_BAD_CSRF_TOKEN', message: 'Stale' })
      )
      api.failNextPullWith(UNAUTHORIZED)

      sync.requestPush()

      await vi.waitFor(() => expect(url()).toBe('/login?returnUrl=%2Ftrips'))
      expect(await db.outbox.count()).toBe(1)
    })

    it('an answer that arrives after a new sign-in does not end the new session', async () => {
      await signedInAndIdle()
      vi.spyOn(api, 'pull').mockImplementationOnce(async () => {
        await session.expire('/trips')
        server.loginAs = NEW_SESSION
        await signIn()
        throw UNAUTHORIZED
      })

      await expect(sync.pull()).rejects.toBe(UNAUTHORIZED)

      expect(session.signedIn()).toBe(true)
    })

    for (const [name, error] of [
      ['a 5xx', new ApiFailure({ kind: 'http', status: 503, message: 'Down' })],
      ['no answer', new ApiFailure({ kind: 'network', message: 'Failed to fetch' })],
    ] as const) {
      it(`${name} never ends the session`, async () => {
        await signedInAndIdle()
        await outbox.enqueue(TOGGLE)
        api.failNextPushWith(error)
        await sync.push()
        api.failNextPullWith(error)
        await expect(sync.pull()).rejects.toBe(error)

        expect(session.signedIn()).toBe(true)
        expect(url()).toBe('/trips')
      })
    }

    it('a 401 read while offline never ends the session', async () => {
      await signedInAndIdle()
      goOffline()
      api.failNextPullWith(UNAUTHORIZED)

      await expect(sync.pull()).rejects.toBe(UNAUTHORIZED)

      expect(session.signedIn()).toBe(true)
      expect(url()).toBe('/trips')
    })
  })

  it('a sign-in while an old push is still on its way sends that change as well', async () => {
    await signIn()
    sync.start()
    await vi.waitFor(() => expect(api.calls).toHaveLength(1))
    await idle()
    const queued = await outbox.enqueue(TOGGLE)
    let fail: (error: Error) => void = () => undefined
    vi.spyOn(api, 'push').mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = reject))
    )
    const old = sync.push()
    await vi.waitFor(() => expect(api.push).toHaveBeenCalled())
    await session.expire('/trips')
    TestBed.tick()
    await signIn()
    TestBed.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))

    fail(new TypeError('Failed to fetch'))
    await old

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0), { timeout: 500 })
    expect(api.pushedIds()).toEqual([queued.id])
  })

  it('a pull of the previous sign-in, answered after the next one, neither writes nor moves the cursor', async () => {
    const meta = TestBed.inject(MetaStore)
    await signIn()
    await sync.pull()
    expect(await meta.get(META_CURSOR)).toBe('fake-1')
    api.queuePullChanges({ table: 'tasks', row: TASK })
    const pull = api.pull.bind(api)
    vi.spyOn(api, 'pull').mockImplementationOnce(async (cursor) => {
      const answer = await pull(cursor)
      await session.signOut()
      await signIn()
      return answer
    })

    await sync.pull()

    expect(await meta.get(META_CURSOR)).toBeUndefined()
    expect(await db.tasks.count()).toBe(0)
  })

  it('a screen that asks for a push or a sync starts the loop when nothing else did', async () => {
    await signIn()
    sync.requestPush()
    await vi.waitFor(() => expect(api.calls.length).toBeGreaterThan(0))
    await idle()
    const before = api.calls.length

    goOffline()
    TestBed.tick()
    goOnline()

    await vi.waitFor(() => expect(api.calls.length).toBeGreaterThan(before))
  })

  it('signed out, a screen that asks starts nothing that reaches the server', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    server.user = null
    await session.restore()
    await outbox.enqueue(TOGGLE)

    sync.requestSync()
    sync.requestPush()
    await pullEveryTrigger()

    expect(api.calls).toEqual([])
  })

  it('the five-minute timer also sends what waits', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    await signIn()
    sync.start()
    await vi.waitFor(() => expect(api.calls).toHaveLength(1))
    await idle()
    const queued = await outbox.enqueue(TOGGLE)

    vi.advanceTimersByTime(5 * 60 * 1000)

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    expect(api.pushedIds()).toEqual([queued.id])
  })

  describe('when a backoff ends', () => {
    beforeEach(async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      await signIn()
      sync.start()
      await vi.waitFor(() => expect(api.calls).toHaveLength(1))
      await idle()
    })

    /** One network blip: the change goes back to the outbox for a second. */
    async function blip() {
      const queued = await outbox.enqueue(TOGGLE)
      api.failNextPushWith(new TypeError('Failed to fetch'))
      sync.requestPush()
      await vi.waitFor(async () =>
        expect(await db.outbox.get(queued.id)).toMatchObject({ state: 'pending', attempts: 1 })
      )
      return queued
    }

    it('the change goes again on its own, with the edit made meanwhile', async () => {
      const first = await blip()
      const second = await outbox.enqueue(TOGGLE)
      sync.requestPush()
      await idle()
      expect(api.pushedIds()).toEqual([first.id])

      clock.advance(1000)

      await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0), { timeout: 3000 })
      expect(api.pushedIds()).toEqual([first.id, first.id, second.id])
    })

    it('a server that stays down is asked once per backoff, never in a loop', async () => {
      const push = vi.spyOn(api, 'push').mockRejectedValue(new TypeError('Failed to fetch'))
      const { id } = await outbox.enqueue(TOGGLE)
      // Its backoff counts from the clock at the answer: the clock moves only after that.
      const failed = (attempts: number) =>
        vi.waitFor(
          async () => expect(await db.outbox.get(id)).toMatchObject({ state: 'pending', attempts }),
          { timeout: 5000 }
        )
      sync.requestPush()
      await failed(1)
      clock.advance(1000)
      await failed(2)

      // The second backoff is two seconds and the clock does not move: nothing more is due.
      await new Promise((resolve) => setTimeout(resolve, 2500))

      expect(push).toHaveBeenCalledTimes(2)
    })

    it('nothing wakes after a sign-out', async () => {
      await blip()
      const before = api.calls.length
      await session.expire('/trips')
      clock.advance(60_000)

      await new Promise((resolve) => setTimeout(resolve, 1500))

      expect(api.calls).toHaveLength(before)
      expect(await db.outbox.count()).toBe(1)
    })

    it('a hidden app waits until it is seen again', async () => {
      await blip()
      const before = api.calls.length
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      clock.advance(60_000)

      await new Promise((resolve) => setTimeout(resolve, 1500))

      expect(api.calls).toHaveLength(before)
    })
  })

  it('offline with a cached session a change waits, and leaves when the network returns', async () => {
    await TestBed.inject(MetaStore).set(META_SESSION, FAKE_SESSION_USER)
    goOffline()
    await session.restore()
    sync.start()
    const queued = await outbox.enqueue(TOGGLE)
    sync.requestPush()
    await idle()
    expect(session.signedIn()).toBe(true)
    expect(api.calls).toEqual([])

    goOnline()

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    expect(api.pushedIds()).toEqual([queued.id])
  })

  it('a pull answered after the sign-out writes nothing on the device', async () => {
    await signIn()
    api.queuePullChanges({ table: 'tasks', row: TASK })
    const pull = api.pull.bind(api)
    vi.spyOn(api, 'pull').mockImplementationOnce(async (cursor) => {
      const answer = await pull(cursor)
      await session.signOut()
      return answer
    })

    await sync.pull()

    expect(await db.tasks.count()).toBe(0)
    expect(await db.meta.count()).toBe(0)
  })
})
