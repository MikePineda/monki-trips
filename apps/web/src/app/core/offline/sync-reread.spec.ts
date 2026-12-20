import 'fake-indexeddb/auto'
import { TestBed } from '@angular/core/testing'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import { FakeSyncServer } from '../../../testing/fake-sync-server'
import {
  TestClock,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { blankEvent } from '../../../testing/fake-trip-content'
import { SessionStore } from '../session/session.store'
import type { MonkiTripsDb } from './db'
import { toEventRecord } from './event-record'
import { META_CURSOR, META_REREAD, MetaStore } from './meta.store'
import { OutboxStore } from './outbox.store'
import type { EventRecord } from './records'
import { SyncCursorExpired } from './sync-api'
import { SyncService } from './sync.service'

const event = (id: string, title: string): EventRecord =>
  toEventRecord(blankEvent({ id, tripId: 't1', title }))

/**
 * A push was applied and its answer lost: the resend answers `duplicate`.
 * Meanwhile pulls went past rows the waiting change hid, so everything is
 * read again, without losing what only the stored cursor brings: deletions.
 */
describe('reading everything again after a lost answer', () => {
  let db: MonkiTripsDb
  let clock: TestClock
  let server: FakeSyncServer
  let sync: SyncService
  let outbox: OutboxStore
  let meta: MetaStore

  beforeEach(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    clock = new TestClock()
    server = new FakeSyncServer()
    await boot()
    for (const id of ['e1', 'e2', 'e3', 'e4']) {
      server.put({ table: 'events', row: event(id, `Event ${id}`) })
    }
    await sync.pull()
    server.pulls.length = 0
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  /** The app as a reload leaves it: new services over the same device data. */
  async function boot() {
    TestBed.resetTestingModule()
    TestBed.configureTestingModule({
      providers: provideOfflineTesting({ db, clock, api: server }),
    })
    sync = TestBed.inject(SyncService)
    outbox = TestBed.inject(OutboxStore)
    meta = TestBed.inject(MetaStore)
    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
  }

  async function rename(id: string, title: string) {
    await db.transaction('rw', [db.events, db.outbox], async () => {
      await db.events.update(id, { title, syncState: 'pending' })
      await outbox.enqueueMutation(db, 't1', {
        entity: 'event',
        op: 'upsert',
        id,
        changes: { title },
        changedAt: clock.now,
      })
    })
  }

  /** A change the server applied without the device knowing, ready to go again. */
  async function lostAnswer() {
    await rename('e1', 'Mine')
    server.loseNextAnswer()
    await sync.push()
    clock.advance(60_000)
  }

  const titles = async () =>
    Object.fromEntries((await db.events.toArray()).map((row) => [row.id, row.title]))

  async function settledLikeTheServer() {
    expect(await db.outbox.count()).toBe(0)
    expect(await meta.get(META_REREAD)).toBeUndefined()
    expect((await db.events.toArray()).every((row) => row.syncState === undefined)).toBe(true)
  }

  it('what a partner deleted before the resend leaves the device', async () => {
    await lostAnswer()
    server.remove('events', 'e2')

    await sync.push()

    expect(Object.keys(await titles())).toEqual(['e1', 'e3', 'e4'])
    await settledLikeTheServer()
  })

  it('a newer edit the waiting change had hidden shows, though the cursor is past it', async () => {
    await lostAnswer()
    server.put({ table: 'events', row: event('e1', 'Newer, theirs') })
    await sync.pull()
    expect((await titles())['e1']).toBe('Mine')

    await sync.push()

    expect((await titles())['e1']).toBe('Newer, theirs')
    await settledLikeTheServer()
  })

  it('what a partner deletes while everything is read again leaves with the next pull', async () => {
    await lostAnswer()
    server.beforePull = (cursor) => {
      if (cursor === null) server.remove('events', 'e3')
    }

    await sync.push()
    await sync.pull()

    expect(Object.keys(await titles())).toEqual(['e1', 'e2', 'e4'])
    await settledLikeTheServer()
  })

  it('it happens once: later pulls only ask for what is new', async () => {
    await lostAnswer()
    await sync.push()
    expect(server.pulls.filter((cursor) => cursor === null)).toHaveLength(1)
    server.pulls.length = 0

    await sync.pull()
    await sync.pull()

    expect(server.pulls).toHaveLength(2)
    expect(server.pulls).not.toContain(null)
  })

  it('cut half way, it goes on from that page after a reload, then stops', async () => {
    await lostAnswer()
    server.put({ table: 'events', row: event('e1', 'Newer, theirs') })
    await sync.pull()
    server.pageSize = 2
    let rereads = 0
    let scratch = false
    server.beforePull = (cursor) => {
      scratch ||= cursor === null
      if (scratch && (rereads += 1) === 2) throw new TypeError('Failed to fetch')
    }
    await sync.push()
    expect((await titles())['e1']).toBe('Mine')
    expect(await meta.get(META_REREAD)).toBeDefined()
    const cursor = await meta.get(META_CURSOR)
    server.pulls.length = 0
    server.beforePull = () => undefined
    server.remove('events', 'e4')

    await boot()
    await sync.pull()

    expect(server.pulls).not.toContain(null)
    expect(server.pulls[0]).toBe(cursor)
    expect((await titles())['e1']).toBe('Newer, theirs')
    expect(Object.keys(await titles())).toEqual(['e1', 'e2', 'e3'])
    await settledLikeTheServer()
  })

  it('a second lost answer during it starts it over', async () => {
    await lostAnswer()
    server.pageSize = 2
    let armed = true
    server.beforePull = async (cursor) => {
      if (armed && (await meta.get(META_REREAD))) {
        if (cursor === null) return
        if (cursor === (await meta.get(META_CURSOR))) return
        armed = false
        await meta.set(META_REREAD, '')
      }
    }

    await sync.push()

    expect(server.pulls.filter((cursor) => cursor === null)).toHaveLength(2)
    await settledLikeTheServer()
  })

  it('an expired cursor reads everything from scratch anyway: nothing is left to read again', async () => {
    await lostAnswer()
    let expired = false
    server.beforePull = (cursor) => {
      if (cursor !== null && !expired) {
        expired = true
        throw new SyncCursorExpired()
      }
    }

    await sync.push()

    expect(server.pulls.filter((cursor) => cursor === null)).toHaveLength(1)
    await settledLikeTheServer()
  })
})
