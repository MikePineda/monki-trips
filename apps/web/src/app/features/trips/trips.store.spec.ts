import 'fake-indexeddb/auto'
import { TestBed } from '@angular/core/testing'
import { apiFakes, provideApiTesting, type ApiFakes } from '../../../testing/api-testing'
import { fakeTrip } from '../../../testing/fake-trips-api'
import {
  TEST_NOW,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import type { MonkiTripsDb } from '../../core/offline/db'
import { OutboxStore } from '../../core/offline/outbox.store'
import { SyncService } from '../../core/offline/sync.service'
import { toTripRecord } from '../../core/offline/trip-record'
import { TripsStore } from './trips.store'

const SERVER = {
  ...fakeTrip({ id: 't1', name: 'Server name' }),
  role: 'owner',
  memberCount: 1,
} as const

describe('TripsStore', () => {
  let db: MonkiTripsDb
  let fakes: ApiFakes
  let store: TripsStore

  beforeEach(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    fakes = apiFakes()
    fakes.trips.trips = [SERVER]
    TestBed.configureTestingModule({
      providers: [...provideOfflineTesting({ db }), ...provideApiTesting(fakes)],
    })
    store = TestBed.inject(TripsStore)
  })

  afterEach(async () => {
    await vi.waitFor(() => expect(TestBed.inject(SyncService).syncing()).toBe(false))
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  for (const refused of [false, true]) {
    it(`a refresh keeps an edit of the trip that is ${refused ? 'refused' : 'on its way'}`, async () => {
      const outbox = TestBed.inject(OutboxStore)
      await db.trips.put({ ...toTripRecord(SERVER), name: 'Mine', syncState: 'pending' })
      const entry = await outbox.enqueueMutation(db, 't1', {
        entity: 'trip',
        op: 'upsert',
        id: 't1',
        changes: { name: 'Mine' },
        changedAt: TEST_NOW,
      })
      if (refused) {
        await outbox.markSyncing(entry.id)
        await outbox.reject(entry.id, 'No')
      }

      await store.refresh()

      expect(await db.trips.get('t1')).toEqual({
        ...toTripRecord(SERVER),
        name: 'Mine',
        syncState: refused ? 'failed' : 'pending',
      })
    })
  }

  it('a refresh replaces the rows nobody touched and drops the trips no longer listed', async () => {
    await db.trips.bulkPut([
      { ...toTripRecord(SERVER), name: 'Old name' },
      { ...toTripRecord(SERVER), id: 'gone' },
    ])

    await store.refresh()

    expect(await db.trips.toArray()).toEqual([toTripRecord(SERVER)])
  })
})
