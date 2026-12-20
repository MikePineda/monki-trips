import { TestBed } from '@angular/core/testing'
import { Router, provideRouter } from '@angular/router'
import { apiFakes, provideApiTesting, type ApiFakes } from '../../../testing/api-testing'
import { fakeDeletedTrip } from '../../../testing/fake-deleted-trips-api'
import { FakeSyncApi } from '../../../testing/fake-sync-api'
import { fakeTrip } from '../../../testing/fake-trips-api'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { ApiFailure } from '../../core/api/api-failure'
import type { MonkiTripsDb } from '../../core/offline/db'
import { SessionStore } from '../../core/session/session.store'
import { DeletedTripsStore } from './deleted-trips.store'

describe('DeletedTripsStore', () => {
  const HARBOUR = fakeDeletedTrip({ id: 'harbour', name: 'Old harbour' })
  const ISLAND = fakeDeletedTrip({ id: 'island', name: 'Island hop' })

  let db: MonkiTripsDb
  let fakes: ApiFakes
  let syncApi: FakeSyncApi
  let store: DeletedTripsStore

  beforeEach(async () => {
    db = freshOfflineDb()
    fakes = apiFakes()
    syncApi = new FakeSyncApi()
    TestBed.configureTestingModule({
      providers: [
        ...provideOfflineTesting({ db, api: syncApi }),
        ...provideApiTesting(fakes),
        provideRouter([]),
        DeletedTripsStore,
      ],
    })
    await TestBed.inject(SessionStore).restore()
    store = TestBed.inject(DeletedTripsStore)
    fakes.deletedTrips.trips = [HARBOUR, ISLAND]
  })

  afterEach(() => resetOfflineTesting(db))

  it('reads the list in the order the server gives', async () => {
    await store.load()

    expect(store.trips()).toEqual([HARBOUR, ISLAND])
  })

  it('a list that cannot be read is empty, not an error of its own', async () => {
    fakes.deletedTrips.failWith = new ApiFailure({ kind: 'network', message: 'offline' })

    await store.load()

    expect(store.trips()).toEqual([])
    expect(store.failure()).toBeNull()
  })

  it('a restored trip leaves the list, returns to the trips on the device and its content is pulled', async () => {
    fakes.deletedTrips.onRestore = (id) => {
      fakes.trips.trips = [
        { ...fakeTrip({ id, name: 'Old harbour' }), role: 'owner', memberCount: 1 },
      ]
    }
    await store.load()

    expect(await store.restore(HARBOUR)).toBe(true)

    expect(fakes.deletedTrips.calls).toEqual(['list', 'restore:harbour'])
    expect(store.trips()).toEqual([ISLAND])
    expect(store.restoring()).toBeNull()
    expect((await db.trips.get('harbour'))?.name).toBe('Old harbour')
    await vi.waitFor(() => expect(syncApi.calls.some((call) => call.kind === 'pull')).toBe(true))
  })

  it('a refused restore keeps the trip, says why, and the next try clears it', async () => {
    await store.load()
    const refused = new ApiFailure({ kind: 'http', status: 404, code: 'E_GONE', message: 'Gone' })
    fakes.deletedTrips.failWith = refused

    expect(await store.restore(HARBOUR)).toBe(false)
    expect(store.failure()).toBe(refused)
    expect(store.trips()).toEqual([HARBOUR, ISLAND])
    expect(store.restoring()).toBeNull()
    expect(fakes.trips.calls).toEqual([])

    expect(await store.restore(HARBOUR)).toBe(true)
    expect(store.failure()).toBeNull()
  })

  it('an ended session signs the person out instead of showing an error', async () => {
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true)
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true)
    await store.load()
    fakes.deletedTrips.failWith = new ApiFailure({ kind: 'http', status: 401, message: 'ended' })

    expect(await store.restore(HARBOUR)).toBe(false)

    expect(store.failure()).toBeNull()
    expect(TestBed.inject(SessionStore).signedIn()).toBe(false)
  })
})
