import { Component } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { Router, provideRouter } from '@angular/router'
import { RouterTestingHarness } from '@angular/router/testing'
import { apiFakes, provideApiTesting, type ApiFakes } from '../../../testing/api-testing'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { ApiFailure } from '../api/api-failure'
import { fakeTrip } from '../../../testing/fake-trips-api'
import type { MonkiTripsDb } from '../offline/db'
import {
  META_ACTIVE_TRIP,
  META_CURSOR,
  META_DEVICE_USER,
  META_SESSION,
  MetaStore,
} from '../offline/meta.store'
import { OnlineStore } from '../offline/online.store'
import { authGuard } from './auth.guard'
import { currentTripGuard } from './current-trip.guard'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import { SessionStore } from './session.store'
import { tripMemberGuard } from './trip-member.guard'

@Component({ template: '<p data-testid="probe.page">page</p>' })
class Page {}

describe('route guards', () => {
  let db: MonkiTripsDb
  let fakes: ApiFakes

  beforeEach(() => {
    db = freshOfflineDb()
    fakes = apiFakes()
    TestBed.configureTestingModule({
      providers: [
        ...provideOfflineTesting({ db }),
        ...provideApiTesting(fakes),
        provideRouter([
          { path: 'login', component: Page },
          { path: 'not-found', component: Page },
          { path: 'trips', component: Page, canActivate: [authGuard] },
          { path: 't/current/add', canActivate: [currentTripGuard], children: [] },
          { path: 't/:tripId/today', component: Page, canActivate: [authGuard, tripMemberGuard] },
          { path: 't/:tripId/add', component: Page },
        ]),
      ],
    })
  })

  afterEach(async () => {
    await resetOfflineTesting(db)
  })

  function goOffline() {
    vi.spyOn(TestBed.inject(OnlineStore), 'online').mockReturnValue(false)
  }

  async function visit(url: string): Promise<string> {
    const harness = await RouterTestingHarness.create()
    await harness.navigateByUrl(url)
    return TestBed.inject(Router).url
  }

  describe('authGuard', () => {
    it('lets a signed-in person through', async () => {
      expect(await visit('/trips')).toBe('/trips')
    })

    it('sends an anonymous online visitor to /login with the return url', async () => {
      fakes.session.user = null

      expect(await visit('/trips')).toBe('/login?returnUrl=%2Ftrips')
    })

    it('never redirects to /login while offline, even with no cached session', async () => {
      goOffline()

      expect(await visit('/trips')).toBe('/trips')
      expect(fakes.session.calls).toEqual([])
    })

    it('offline guard keeps the cached session', async () => {
      await TestBed.inject(MetaStore).set(META_SESSION, { ...FAKE_SESSION_USER, id: 'u1' })
      goOffline()

      expect(await visit('/trips')).toBe('/trips')
      expect(fakes.session.calls).toEqual([])
    })
  })

  describe('a cached session the server has ended', () => {
    beforeEach(async () => {
      await TestBed.inject(MetaStore).set(META_SESSION, { ...FAKE_SESSION_USER, id: 'u1' })
      fakes.session.user = null
    })

    it('opens the page at once, then asks to sign in and comes back to it', async () => {
      await visit('/trips')

      await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/login?returnUrl=%2Ftrips'))
    })

    it('leaves a public page alone', async () => {
      await visit('/t/trip-9/add')
      await TestBed.inject(SessionStore).restore()
      await vi.waitFor(() => expect(TestBed.inject(SessionStore).state()).toBe('anonymous'))
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(TestBed.inject(Router).url).toBe('/t/trip-9/add')
    })

    it('two calls that find out at once do not send the sign-in page to itself', async () => {
      await visit('/trips')
      const session = TestBed.inject(SessionStore)
      await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/login?returnUrl=%2Ftrips'))

      await session.expire()

      expect(TestBed.inject(Router).url).toBe('/login?returnUrl=%2Ftrips')
    })

    it('found out while a page is opening, the sign-in comes back to that page', async () => {
      const session = TestBed.inject(SessionStore)
      const router = TestBed.inject(Router)
      let expired: Promise<void> | undefined
      vi.spyOn(session, 'restore').mockImplementationOnce(async () => {
        expired = session.expire()
        return FAKE_SESSION_USER
      })

      await visit('/trips?from=link').catch(() => undefined)
      await expired

      expect(router.url).toBe('/login?returnUrl=%2Ftrips%3Ffrom%3Dlink')
    })
  })

  describe('tripMemberGuard', () => {
    it('opens a trip the device already holds without asking the server', async () => {
      await db.trips.put({
        id: 'trip-1',
        name: 'Sample',
        startDate: '2027-01-20',
        endDate: '2027-02-06',
        baseCurrency: 'EUR',
        updatedAt: '2026-11-07T00:00:00.000Z',
      })

      expect(await visit('/t/trip-1/today')).toBe('/t/trip-1/today')
      expect(fakes.trips.calls).toEqual([])
    })

    it('fetches an unknown trip from the server, lets a member in and caches it', async () => {
      fakes.trips.trips = [
        { ...fakeTrip({ id: 'trip-2', name: 'Fetched' }), role: 'owner', memberCount: 1 },
      ]

      expect(await visit('/t/trip-2/today')).toBe('/t/trip-2/today')
      expect(fakes.trips.calls).toContain('snapshot:trip-2')
      expect((await db.trips.get('trip-2'))?.name).toBe('Fetched')
    })

    it('a pull that lands while the snapshot travels is not overwritten by it', async () => {
      const meta = TestBed.inject(MetaStore)
      fakes.trips.trips = [
        { ...fakeTrip({ id: 'trip-2', name: 'Old name' }), role: 'owner', memberCount: 1 },
      ]
      const answer = fakes.trips.snapshot.bind(fakes.trips)
      vi.spyOn(fakes.trips, 'snapshot').mockImplementationOnce(async (tripId) => {
        const stale = await answer(tripId)
        await db.trips.put({
          id: 'trip-2',
          name: 'New name',
          startDate: '2027-01-20',
          endDate: '2027-02-06',
          baseCurrency: 'EUR',
          updatedAt: '2026-11-07T00:00:00.000Z',
        })
        await meta.set(META_CURSOR, 'after')
        return stale
      })

      expect(await visit('/t/trip-2/today')).toBe('/t/trip-2/today')
      expect((await db.trips.get('trip-2'))?.name).toBe('New name')
    })

    it('a foreign trip is not found: the not-found page, never a forbidden screen', async () => {
      fakes.trips.trips = [{ ...fakeTrip({ id: 'trip-2' }), role: 'owner', memberCount: 1 }]

      expect(await visit('/t/someone-elses/today')).toBe('/not-found')
    })

    it('offline with no copy it lets the page explain instead of redirecting', async () => {
      await TestBed.inject(MetaStore).set(META_SESSION, { ...FAKE_SESSION_USER, id: 'u1' })
      goOffline()

      expect(await visit('/t/unknown/today')).toBe('/t/unknown/today')
    })

    it('trip member guard refuses cached trips of another device user', async () => {
      // The device copy belongs to the account that used it before this session.
      await TestBed.inject(MetaStore).set(META_DEVICE_USER, 'previous-account')
      await db.trips.put({
        id: 'trip-of-previous',
        name: 'Not yours',
        startDate: '2027-01-20',
        endDate: '2027-02-06',
        baseCurrency: 'EUR',
        updatedAt: '2026-11-07T00:00:00.000Z',
      })
      const session = TestBed.inject(SessionStore)
      vi.spyOn(session, 'restore').mockResolvedValue(FAKE_SESSION_USER)

      expect(await visit('/t/trip-of-previous/today')).toBe('/not-found')
      expect(fakes.trips.calls).toContain('snapshot:trip-of-previous')
    })

    it('offline, a cached trip of another device user is not found either', async () => {
      await TestBed.inject(MetaStore).set(META_DEVICE_USER, 'previous-account')
      await db.trips.put({
        id: 'trip-of-previous',
        name: 'Not yours',
        startDate: '2027-01-20',
        endDate: '2027-02-06',
        baseCurrency: 'EUR',
        updatedAt: '2026-11-07T00:00:00.000Z',
      })
      goOffline()

      expect(await visit('/t/trip-of-previous/today')).toBe('/not-found')
    })

    it('401 online clears the session and goes to sign in with the return url', async () => {
      await TestBed.inject(MetaStore).set(META_SESSION, { ...FAKE_SESSION_USER, id: 'u1' })
      fakes.trips.failWith = new ApiFailure({
        kind: 'http',
        status: 401,
        code: 'E_UNAUTHORIZED',
        message: 'Sign in first',
      })

      expect(await visit('/t/trip-9/today')).toBe('/login?returnUrl=%2Ft%2Ftrip-9%2Ftoday')
      expect(await TestBed.inject(MetaStore).get(META_SESSION)).toBeUndefined()
    })
  })

  describe('currentTripGuard', () => {
    it('resolves the active trip and keeps the rest of the path', async () => {
      await TestBed.inject(MetaStore).set(META_ACTIVE_TRIP, 'trip-9')

      expect(await visit('/t/current/add')).toBe('/t/trip-9/add')
    })

    it('with no active trip it goes to the list', async () => {
      expect(await visit('/t/current/add')).toBe('/trips')
    })
  })
})
