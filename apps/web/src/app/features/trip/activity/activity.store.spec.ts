import { TestBed } from '@angular/core/testing'
import { provideRouter } from '@angular/router'
import { apiFakes, provideApiTesting } from '../../../../testing/api-testing'
import { fakeActivityEntry } from '../../../../testing/fake-activity-api'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../../testing/offline-testing'
import type { MonkiTripsDb } from '../../../core/offline/db'
import { ACTIVITY_CACHE_LIMIT, ActivityStore } from './activity.store'

describe('ActivityStore', () => {
  let db: MonkiTripsDb

  beforeEach(() => {
    db = freshOfflineDb()
  })

  afterEach(async () => {
    await resetOfflineTesting(db)
  })

  it('stops offering more once older lines no longer fit on the device', async () => {
    const fakes = apiFakes()
    TestBed.configureTestingModule({
      providers: [
        ...provideOfflineTesting({ db }),
        ...provideApiTesting(fakes),
        provideRouter([]),
        ActivityStore,
      ],
    })
    const lines = Array.from({ length: ACTIVITY_CACHE_LIMIT }, (_, index) =>
      fakeActivityEntry({
        id: `line-${index}`,
        createdAt: new Date(Date.UTC(2026, 10, 7, 11) - index * 60_000).toISOString(),
      })
    )
    const older = fakeActivityEntry({ id: 'older', createdAt: '2026-10-20T08:00:00.000Z' })
    fakes.activity.pages.set(null, { entries: lines, nextCursor: 'after-the-limit' })
    fakes.activity.pages.set('after-the-limit', { entries: [older], nextCursor: 'oldest' })
    const store = TestBed.inject(ActivityStore)

    await store.refresh('trip-1')
    expect(store.hasMore()).toBe(true)
    await store.loadMore('trip-1')

    expect(store.hasMore()).toBe(false)
    expect(await db.activity.count()).toBe(ACTIVITY_CACHE_LIMIT)
    expect(await db.activity.get('older')).toBeUndefined()
  })
})
