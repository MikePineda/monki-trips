import 'fake-indexeddb/auto'
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import type { SyncMutation, SyncMutationResult } from '@monkitrips/shared'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import {
  TestClock,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import type { ApiClient } from '../api/api'
import { RealSyncApi } from '../api/real-sync-api'
import { SessionStore } from '../session/session.store'
import type { MonkiTripsDb } from './db'
import type { OutboxMutation } from './mutation'
import { SEND_LEASE_MS, leaseEnd } from './outbox-queue'
import { OutboxStore } from './outbox.store'
import { SyncService } from './sync.service'

/**
 * The server's side of a push: it applies a mutation once, never brings a
 * deleted row back, and answers `E_ROW_DELETED` to the deletion of a row it
 * has no trace of. A request may take its time to get there.
 */
class SlowServer {
  readonly rows = new Map<string, 'live' | 'deleted'>()
  /** What was answered, in order. */
  readonly log: string[] = []
  private readonly applied = new Set<string>()
  private slow: { arrive: Promise<unknown>; sent: () => void } | undefined

  /** The next push travels until `release`; `sent` tells when it left. */
  slowNext() {
    let release!: () => void
    const arrive = new Promise<void>((done) => (release = done))
    const sent = new Promise<void>((done) => (this.slow = { arrive, sent: done }))
    return { sent, release }
  }

  readonly loader = async () =>
    ({
      request: async (route: string, options: { body: { mutations: SyncMutation[] } }) => {
        if (route === 'sync.pull') {
          return { data: { cursor: 'c', hasMore: false, changes: [] } }
        }
        const slow = this.slow
        this.slow = undefined
        slow?.sent()
        await slow?.arrive
        return { data: { results: options.body.mutations.map((one) => this.answer(one)) } }
      },
    }) as unknown as ApiClient

  private answer({ mutationId, op, id }: SyncMutation): SyncMutationResult {
    const row = this.rows.get(id)
    const deleted = { code: 'E_ROW_DELETED', message: 'deleted' }
    let result: SyncMutationResult = { mutationId, status: 'applied' }
    if (this.applied.has(mutationId)) {
      result = { mutationId, status: 'duplicate' }
    } else if (op === 'delete' ? row === undefined : row === 'deleted') {
      result = { mutationId, status: 'rejected', error: deleted }
    } else {
      this.applied.add(mutationId)
      this.rows.set(id, op === 'delete' ? 'deleted' : 'live')
    }
    this.log.push(`${op}:${result.status}`)
    return result
  }
}

/** Two tabs of the app share one outbox; each has its own sync loop, past its boot. */
describe('two tabs sending the same outbox', () => {
  let db: MonkiTripsDb
  let clock: TestClock
  let server: SlowServer
  let a: { sync: SyncService; outbox: OutboxStore }
  let b: { sync: SyncService; outbox: OutboxStore }

  beforeEach(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    clock = new TestClock()
    server = new SlowServer()
    TestBed.configureTestingModule({
      providers: provideOfflineTesting({ db, clock, api: new RealSyncApi(server.loader) }),
    })
    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
    a = tab()
    b = tab()
    await a.sync.push()
    await b.sync.push()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  function tab() {
    const injector = createEnvironmentInjector(
      [SyncService, OutboxStore],
      TestBed.inject(EnvironmentInjector)
    )
    return { sync: injector.get(SyncService), outbox: injector.get(OutboxStore) }
  }

  function change(op: 'upsert' | 'delete'): OutboxMutation {
    const changes = op === 'upsert' ? { title: 'Mine' } : {}
    return { entity: 'task', op, id: 'k1', changes, changedAt: clock.now }
  }

  /** B is sending the creation of a row; the person deletes that row meanwhile. */
  async function deletedWhileCreationTravels() {
    const creation = await b.outbox.enqueueMutation(db, 't1', change('upsert'))
    const request = server.slowNext()
    const pushing = b.sync.push()
    await request.sent
    clock.advance(1000)
    await a.outbox.enqueueMutation(db, 't1', change('delete'))
    return { creation, pushing, ...request }
  }

  it('a deletion waits for the creation another tab is sending, and then goes', async () => {
    const { pushing, release } = await deletedWhileCreationTravels()

    await a.sync.push()
    expect(server.log).toEqual([])
    release()
    await pushing

    expect(server.log).toEqual(['upsert:applied', 'delete:applied'])
    expect(server.rows.get('k1')).toBe('deleted')
    expect(await db.outbox.count()).toBe(0)
  })

  it('a creation asked for again waits for the deletion another tab is sending, and leaves with it', async () => {
    const creation = await b.outbox.enqueueMutation(db, 't1', change('upsert'))
    await b.outbox.markSyncing(creation.id)
    await b.outbox.reject(creation.id, 'Too old')
    clock.advance(1000)
    await b.outbox.enqueueMutation(db, 't1', change('delete'))
    const { sent, release } = server.slowNext()
    const pushing = b.sync.push()
    await sent
    await a.outbox.retry(creation.id)

    await a.sync.push()
    release()
    await pushing

    expect(server.log).toEqual(['delete:rejected'])
    expect(server.rows.has('k1')).toBe(false)
    expect(await db.outbox.count()).toBe(0)
  })

  it('both tabs asked to push at once send each change once', async () => {
    await a.outbox.enqueueMutation(db, 't1', change('upsert'))

    await Promise.all([a.sync.push(), b.sync.push()])

    expect(server.log).toEqual(['upsert:applied'])
    expect(await db.outbox.count()).toBe(0)
  })

  describe('when the tab that was sending is killed', () => {
    for (const landed of [true, false]) {
      it(`the deletion still waits for the creation, which goes again by itself (${landed ? 'it had arrived' : 'it had not'})`, async () => {
        const { creation, release } = await deletedWhileCreationTravels()
        // B never writes another thing on the device.
        vi.spyOn(b.outbox, 'acknowledgeIn').mockReturnValue(new Promise(() => undefined))
        if (landed) {
          release()
          await vi.waitFor(() => expect(server.log).toHaveLength(1))
          server.log.length = 0
        }

        clock.advance(SEND_LEASE_MS - 1001)
        await a.sync.push()
        expect(server.log).toEqual([])
        expect(await db.outbox.get(creation.id)).toMatchObject({ state: 'syncing' })

        clock.advance(1)
        await a.sync.push()

        expect(server.log).toEqual([
          landed ? 'upsert:duplicate' : 'upsert:applied',
          'delete:applied',
        ])
        expect(server.rows.get('k1')).toBe('deleted')
        expect(await db.outbox.count()).toBe(0)
      })
    }

    it('nobody has to ask: the tab that is left wakes up for it', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      a.sync.start()
      TestBed.tick()
      const orphan = await a.outbox.enqueueMutation(db, 't1', change('upsert'))
      await b.outbox.markSyncing(orphan.id)
      // Half a second before its lease ends.
      const sentAt = new Date(Date.parse(clock.now) - SEND_LEASE_MS + 500).toISOString()
      await db.outbox.update(orphan.id, { sentAt })
      await vi.waitFor(() => expect(a.outbox.nextRetryAt()).toBe(leaseEnd({ ...orphan, sentAt })))
      TestBed.tick()

      clock.advance(500)

      await vi.waitFor(() => expect(server.log).toEqual(['upsert:applied']), { timeout: 3000 })
    })
  })

  it('a tab that was only asleep and answers late undoes nothing', async () => {
    const { pushing, release } = await deletedWhileCreationTravels()
    clock.advance(SEND_LEASE_MS)
    await a.sync.push()
    expect(server.rows.get('k1')).toBe('deleted')

    release()
    await pushing.catch(() => undefined)

    expect(server.log).toEqual(['upsert:applied', 'delete:applied', 'upsert:duplicate'])
    expect(server.rows.get('k1')).toBe('deleted')
    expect(await db.outbox.count()).toBe(0)
  })
})
