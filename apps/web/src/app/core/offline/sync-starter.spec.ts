import { TestBed } from '@angular/core/testing'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { SessionStore } from '../session/session.store'
import type { MonkiTripsDb } from './db'
import { SyncStarter } from './sync-starter'
import { SyncService } from './sync.service'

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
})
