import 'fake-indexeddb/auto'
import { TestBed } from '@angular/core/testing'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import {
  TestClock,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { SlowSyncServer } from '../../../testing/slow-sync-server'
import { RealSyncApi } from '../api/real-sync-api'
import { SessionStore } from '../session/session.store'
import type { MonkiTripsDb } from './db'
import type { OutboxMutation } from './mutation'
import { OutboxStore } from './outbox.store'
import { SyncService } from './sync.service'

const AN_HOUR = 3_600_000

describe('a device whose clock goes back while changes wait', () => {
  let db: MonkiTripsDb
  let clock: TestClock
  let server: SlowSyncServer
  let outbox: OutboxStore
  let sync: SyncService

  beforeEach(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    clock = new TestClock()
    server = new SlowSyncServer()
    TestBed.configureTestingModule({
      providers: provideOfflineTesting({ db, clock, api: new RealSyncApi(server.loader) }),
    })
    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
    outbox = TestBed.inject(OutboxStore)
    sync = TestBed.inject(SyncService)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  function queue(op: 'upsert' | 'delete', changes: Record<string, unknown> = {}) {
    const mutation: OutboxMutation = { entity: 'task', op, id: 'k1', changes, changedAt: clock.now }
    return outbox.enqueueMutation(db, 't1', mutation)
  }

  it('a creation, an edit and a deletion are sent in the order the person made them', async () => {
    await queue('upsert', { title: 'Mine' })
    clock.advance(-AN_HOUR)
    await queue('upsert', { title: 'Better' })
    clock.advance(-AN_HOUR)
    await queue('delete')

    await sync.push()

    expect(server.log).toEqual(['upsert:applied', 'upsert:applied', 'delete:applied'])
    expect(server.rows.get('k1')).toBe('deleted')
    expect(await db.outbox.count()).toBe(0)
  })

  it('the row keeps showing the last thing the person typed', async () => {
    await queue('upsert', { title: 'Mine' })
    clock.advance(-AN_HOUR)
    await queue('upsert', { title: 'Better' })

    const [row] = (await outbox.unsettledByRow(db)).values()

    expect(row.changes).toEqual({ title: 'Better' })
  })

  it('the time the person made each change is sent as the clock said it', async () => {
    await queue('upsert', { title: 'Mine' })
    clock.advance(-AN_HOUR)
    const edit = await queue('upsert', { title: 'Better' })

    expect(edit.payload).toMatchObject({ changedAt: clock.now })
    expect(edit.nextAttemptAt).toBeNull()
  })

  it('a refused creation asked for again still goes before the deletion made later', async () => {
    const creation = await queue('upsert', { title: 'Mine' })
    await outbox.markSyncing(creation.id)
    await outbox.reject(creation.id, 'Too old')
    clock.advance(-AN_HOUR)
    await queue('delete')
    clock.advance(-AN_HOUR)
    await outbox.retry(creation.id)

    await sync.push()

    expect(server.log).toEqual(['upsert:applied', 'delete:applied'])
    expect(server.rows.get('k1')).toBe('deleted')
    expect(await db.outbox.count()).toBe(0)
  })

  it('a refused creation nobody asked for again leaves with the deletion', async () => {
    const creation = await queue('upsert', { title: 'Mine' })
    await outbox.markSyncing(creation.id)
    await outbox.reject(creation.id, 'Too old')
    clock.advance(-AN_HOUR)
    await queue('delete')

    await sync.push()

    expect(server.log).toEqual(['delete:rejected'])
    expect(await db.outbox.count()).toBe(0)
  })
})
