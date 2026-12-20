import { TestBed } from '@angular/core/testing'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import {
  TEST_NOW,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { SessionStore } from '../session/session.store'
import { fakeTrip } from '../../../testing/fake-trips-api'
import type { MonkiTripsDb } from './db'
import { META_SESSION, MetaStore } from './meta.store'
import { OutboxStore } from './outbox.store'
import { SYNC_LOADER, SyncStarter } from './sync-starter'
import { SyncService } from './sync.service'
import { toTripRecord } from './trip-record'

describe('SyncStarter', () => {
  let db: MonkiTripsDb

  beforeEach(() => {
    db = freshOfflineDb()
    TestBed.configureTestingModule({ providers: provideOfflineTesting({ db }) })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  it('leaves the sync loop alone until somebody is signed in, then starts it', async () => {
    const start = vi.spyOn(SyncService.prototype, 'start').mockReturnValue()
    TestBed.inject(SyncStarter).start()
    TestBed.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(start).not.toHaveBeenCalled()

    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
    TestBed.tick()

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
  })

  it('a chunk that did not load is asked for again when the app is seen', async () => {
    const start = vi.spyOn(SyncService.prototype, 'start').mockReturnValue()
    const load = vi
      .fn<() => Promise<typeof SyncService>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValue(SyncService)
    TestBed.overrideProvider(SYNC_LOADER, { useValue: load })
    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
    TestBed.inject(SyncStarter).start()
    TestBed.tick()
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(start).not.toHaveBeenCalled()

    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(load).toHaveBeenCalledOnce()
    seen.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    document.dispatchEvent(new Event('visibilitychange'))
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('after a cold start with no network a refused value shows again, though the loop loads late', async () => {
    const outbox = TestBed.inject(OutboxStore)
    const meta = TestBed.inject(MetaStore)
    const row = {
      ...fakeTrip({ id: 't1', name: 'Server' }),
      role: 'owner',
      memberCount: 1,
    } as const
    await db.trips.put(toTripRecord(row))
    const entry = await outbox.enqueueMutation(db, 't1', {
      entity: 'trip',
      op: 'upsert',
      id: 't1',
      changes: { name: 'Mine' },
      changedAt: TEST_NOW,
    })
    await outbox.markSyncing(entry.id)
    await outbox.reject(entry.id, 'No')
    await meta.set(META_SESSION, FAKE_SESSION_USER)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))

    TestBed.inject(SyncStarter).start()
    await TestBed.inject(SessionStore).restore()

    await vi.waitFor(async () =>
      expect(await db.trips.get('t1')).toMatchObject({ name: 'Mine', syncState: 'failed' })
    )
  })
})
