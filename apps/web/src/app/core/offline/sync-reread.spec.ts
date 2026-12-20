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
import { syncedEntitiesKey } from './entity-tables'
import { toEventRecord } from './event-record'
import { META_CURSOR, META_REREAD, META_SYNCED_ENTITIES, MetaStore } from './meta.store'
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

  describe('for an entity this version maps and the last one did not', () => {
    /** The app updated: the cursor is past event e1, which the old mapping skipped. */
    async function updated() {
      await db.events.delete('e1')
      await meta.set(META_SYNCED_ENTITIES, 'trip')
      return meta.get<string>(META_CURSOR)
    }

    async function upToDate() {
      expect(await meta.get(META_REREAD)).toBeUndefined()
      expect(await meta.get(META_SYNCED_ENTITIES)).toBe(syncedEntitiesKey())
    }

    it('its rows arrive, and what was deleted meanwhile leaves', async () => {
      const cursor = await updated()
      server.remove('events', 'e2')

      await sync.pull()

      expect(Object.keys(await titles())).toEqual(['e1', 'e3', 'e4'])
      expect(server.pulls).toEqual([cursor, null])
      await upToDate()
      server.pulls.length = 0
      await sync.pull()
      expect(server.pulls).toHaveLength(1)
      expect(server.pulls).not.toContain(null)
    })

    it('cut before the second reading, the next start still does it', async () => {
      await updated()
      server.remove('events', 'e2')
      server.beforePull = (cursor) => {
        if (cursor === null) throw new TypeError('Failed to fetch')
      }
      await expect(sync.pull()).rejects.toThrow('Failed to fetch')
      expect(Object.keys(await titles())).toEqual(['e3', 'e4'])
      server.beforePull = () => undefined

      await boot()
      await sync.pull()

      expect(Object.keys(await titles())).toEqual(['e1', 'e3', 'e4'])
      await upToDate()
    })

    it('a pull that fails at once changes nothing, so the next one does it all', async () => {
      const cursor = await updated()
      server.beforePull = () => {
        throw new TypeError('Failed to fetch')
      }
      await expect(sync.pull()).rejects.toThrow('Failed to fetch')
      expect(await meta.get(META_CURSOR)).toBe(cursor)
      expect(await meta.get(META_SYNCED_ENTITIES)).toBe('trip')
      server.beforePull = () => undefined

      await sync.pull()

      expect(Object.keys(await titles())).toEqual(['e1', 'e2', 'e3', 'e4'])
      await upToDate()
    })

    it('a reading the old version left half way starts over', async () => {
      await updated()
      await meta.set(META_REREAD, '3')

      await sync.pull()

      expect(Object.keys(await titles())).toEqual(['e1', 'e2', 'e3', 'e4'])
      await upToDate()
    })

    it('a device with no cursor reads from scratch once, not twice', async () => {
      await updated()
      await meta.remove(META_CURSOR)
      server.pageSize = 3

      await sync.pull()

      expect(server.pulls).toEqual([null, '3'])
      expect(Object.keys(await titles())).toEqual(['e1', 'e2', 'e3', 'e4'])
      await upToDate()
    })

    it('an expired cursor is one reading from scratch, with nothing left to read again', async () => {
      const cursor = await updated()
      server.remove('events', 'e2')
      server.beforePull = (asked) => {
        if (asked === cursor) throw new SyncCursorExpired()
      }

      await sync.pull()

      expect(server.pulls).toEqual([cursor, null])
      expect(Object.keys(await titles())).toEqual(['e1', 'e3', 'e4'])
      await upToDate()
    })

    it('a cursor that expires during the second reading starts it from scratch, and it ends', async () => {
      const cursor = await updated()
      server.remove('events', 'e2')
      server.pageSize = 2
      let expired = false
      server.beforePull = (asked) => {
        if (!expired && asked !== null && server.pulls.includes(null)) {
          expired = true
          throw new SyncCursorExpired()
        }
      }

      await sync.pull()

      expect(expired).toBe(true)
      expect(server.pulls[0]).toBe(cursor)
      expect(server.pulls.filter((asked) => asked === null)).toHaveLength(2)
      expect(Object.keys(await titles())).toEqual(['e1', 'e3', 'e4'])
      await upToDate()
    })

    it('a tab still on the old version never finishes the second reading for this one', async () => {
      await lostAnswer()
      let armed = true
      server.beforePull = async (asked) => {
        if (armed && asked === null) {
          armed = false
          // Meanwhile a newer version, in another tab, asked for its own.
          await meta.set(META_SYNCED_ENTITIES, 'a-newer-mapping')
          await meta.set(META_REREAD, '')
        }
      }

      await sync.push()

      expect(await meta.get(META_REREAD)).toBe('')
      expect(await meta.get(META_SYNCED_ENTITIES)).toBe('a-newer-mapping')
    })
  })
})
