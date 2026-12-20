import 'fake-indexeddb/auto'
import { TestBed } from '@angular/core/testing'
import type { TripContentSnapshot } from '@monkitrips/shared'
import { apiFakes, provideApiTesting, type ApiFakes } from '../../../testing/api-testing'
import { FakeSyncApi } from '../../../testing/fake-sync-api'
import { blankEvent, blankSegment } from '../../../testing/fake-trip-content'
import { FAKE_SESSION_USER } from '../../../testing/fake-session-api'
import { fakeTrip } from '../../../testing/fake-trips-api'
import { expenseRecord, expenseRow } from '../../../testing/money-fixtures'
import { taskFixture } from '../../../testing/task-fixtures'
import {
  TEST_NOW,
  TestClock,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { SessionStore } from '../session/session.store'
import type { MonkiTripsDb } from './db'
import { deriveEventInstants } from './derive-local-row'
import { toEventRecord } from './event-record'
import { FailedChangesService } from './failed-changes.service'
import { META_CURSOR, MetaStore } from './meta.store'
import { outboxMutation, type OutboxMutation } from './mutation'
import { OutboxStore } from './outbox.store'
import type { EventRecord, ExpenseShareRecord, TaskRecord } from './records'
import { toSegmentRecord } from './segment-record'
import { SyncService } from './sync.service'

const TRIP = 'trip-1'
const EARLIER = '2026-11-07T10:00:00.000Z'
const LATER = '2026-11-07T11:00:00.000Z'

/** The server's event; the device's copies start from it. */
const SERVER_EVENT = blankEvent({
  id: 'e1',
  tripId: TRIP,
  title: 'Harbour walk',
  startsLocal: '2027-01-21T09:00',
  startTz: 'Asia/Bangkok',
  startsAt: '2027-01-21T02:00:00.000Z',
  startsOn: '2027-01-21',
  updatedAt: '2026-11-07T09:00:00.000Z',
})

function eventRecord(changes: Partial<EventRecord>): EventRecord {
  const row = { ...toEventRecord(SERVER_EVENT), ...changes }
  return { ...row, ...deriveEventInstants(row) }
}

const share = (id: string, travellerId: string, shareMinor: number, updatedAt = EARLIER) => ({
  id,
  tripId: TRIP,
  expenseId: 'x1',
  travellerId,
  shareMinor,
  updatedAt,
})
const wire = ({ id, travellerId, shareMinor }: ExpenseShareRecord) => ({
  id,
  travellerId,
  shareMinor,
})

describe('FailedChangesService', () => {
  let db: MonkiTripsDb
  let clock: TestClock
  let api: FakeSyncApi
  let fakes: ApiFakes
  let outbox: OutboxStore
  let sync: SyncService
  let failed: FailedChangesService

  beforeEach(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    clock = new TestClock()
    api = new FakeSyncApi()
    fakes = apiFakes()
    TestBed.configureTestingModule({
      providers: [...provideOfflineTesting({ db, clock, api }), ...provideApiTesting(fakes)],
    })
    outbox = TestBed.inject(OutboxStore)
    sync = TestBed.inject(SyncService)
    failed = TestBed.inject(FailedChangesService)
    await TestBed.inject(SessionStore).setUser(FAKE_SESSION_USER)
  })

  afterEach(async () => {
    await vi.waitFor(() => expect(sync.syncing()).toBe(false))
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  /** What the server's snapshot of the trip answers. */
  function serverHas(content: Partial<TripContentSnapshot>) {
    fakes.trips.trips = [{ ...fakeTrip({ id: TRIP }), role: 'owner', memberCount: 1 }]
    fakes.trips.contentByTrip.set(TRIP, content)
  }

  async function queue(
    mutation: Partial<OutboxMutation> & Pick<OutboxMutation, 'entity' | 'id'>
  ): Promise<string> {
    const payload: OutboxMutation = {
      op: 'upsert',
      changes: {},
      changedAt: EARLIER,
      ...mutation,
    }
    clock.advance(1)
    const entry = await outbox.enqueueMutation(db, TRIP, payload)
    return entry.id
  }

  async function refuse(
    mutation: Partial<OutboxMutation> & Pick<OutboxMutation, 'entity' | 'id'>
  ): Promise<string> {
    const id = await queue(mutation)
    await outbox.markSyncing(id)
    await outbox.reject(id, 'Refused')
    return id
  }

  /** Nothing is sent: the spec looks at the outbox as the decision left it. */
  function hold() {
    return vi.spyOn(sync, 'requestSync').mockImplementation(() => undefined)
  }
  const mutationOf = async (id: string) => outboxMutation((await db.outbox.get(id))!)

  describe('retry', () => {
    it('an untouched change goes again as it was, under the same mutation id, and syncs at once', async () => {
      await db.events.put(eventRecord({ title: 'Night walk', syncState: 'failed' }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      const sent = vi.spyOn(api, 'push')

      await failed.retry(id)

      await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
      expect(sent.mock.calls[0]?.[0][0]).toMatchObject({
        id,
        payload: { changes: { title: 'Night walk' }, changedAt: EARLIER },
      })
    })

    it('says when the person asked, so a creation too old to go by itself is saved', async () => {
      hold()
      await db.tasks.put(taskFixture({ id: 'k1', syncState: 'failed' }))
      const id = await refuse({ entity: 'task', id: 'k1', changes: { title: 'Pack' } })
      expect(await mutationOf(id)).not.toHaveProperty('retriedAt')

      await failed.retry(id)
      const asked = clock.now
      expect(await mutationOf(id)).toMatchObject({ changedAt: EARLIER, retriedAt: asked })

      await outbox.markSyncing(id)
      await outbox.reject(id, 'Refused')
      clock.advance(1000)
      await failed.retry(id)
      expect(await mutationOf(id)).toMatchObject({ changedAt: EARLIER, retriedAt: clock.now })
    })

    it('a value fixed on the device since is what goes', async () => {
      hold()
      await db.events.put(eventRecord({ startsLocal: '2027-03-28T03:30', syncState: 'failed' }))
      const id = await refuse({
        entity: 'event',
        id: 'e1',
        changes: { startsLocal: '2027-03-28T02:30' },
      })
      await queue({
        entity: 'event',
        id: 'e1',
        changes: { startsLocal: '2027-03-28T03:30' },
        changedAt: LATER,
      })

      await failed.retry(id)

      expect(await db.outbox.get(id)).toMatchObject({ state: 'pending', error: null, attempts: 0 })
      expect(await mutationOf(id)).toMatchObject({
        changes: { startsLocal: '2027-03-28T03:30' },
        changedAt: LATER,
      })
    })

    it('takes the time of the fix when the fix itself is still queued, so neither loses to the other', async () => {
      hold()
      await db.events.put(eventRecord({ title: 'Dawn walk', syncState: 'failed' }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      await queue({
        entity: 'event',
        id: 'e1',
        changes: { title: 'Dawn walk' },
        changedAt: LATER,
      })

      await failed.retry(id)

      expect(await mutationOf(id)).toMatchObject({
        changes: { title: 'Dawn walk' },
        changedAt: LATER,
      })
    })

    it('the row stops needing attention only when nothing else of it is refused', async () => {
      hold()
      await db.events.put(eventRecord({ title: 'Night walk', notes: 'x', syncState: 'failed' }))
      const first = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      const second = await refuse({ entity: 'event', id: 'e1', changes: { notes: 'x' } })

      await failed.retry(first)
      expect((await db.events.get('e1'))?.syncState).toBe('failed')

      await failed.retry(second)
      expect((await db.events.get('e1'))?.syncState).toBe('pending')
    })

    it("a trip's dates and an emergency section go with their device values", async () => {
      hold()
      await db.trips.put({
        id: TRIP,
        name: 'Demo loop',
        startDate: '2027-01-22',
        endDate: '2027-01-24',
        baseCurrency: 'EUR',
        updatedAt: LATER,
        syncState: 'failed',
      })
      await db.emergency.put({
        id: TRIP,
        tripId: TRIP,
        content: { notes: 'Fixed' },
        schemaVersion: 1,
        updatedAt: LATER,
        syncState: 'failed',
      })
      const dates = await refuse({
        entity: 'trip',
        id: TRIP,
        changes: { startsOn: '2027-02-30' },
      })
      const notes = await refuse({ entity: 'emergency', id: TRIP, changes: { notes: 'Broken' } })
      await queue({ entity: 'trip', id: TRIP, changes: { startsOn: '2027-01-22' } })
      await queue({ entity: 'emergency', id: TRIP, changes: { notes: 'Fixed' } })

      await failed.retry(dates)
      await failed.retry(notes)

      expect((await mutationOf(dates))?.changes).toEqual({ startsOn: '2027-01-22' })
      expect((await mutationOf(notes))?.changes).toEqual({ notes: 'Fixed' })
    })

    it("a refused split goes again as it was, though the device shows the server's meanwhile", async () => {
      hold()
      await db.expenses.put(expenseRecord({ id: 'x1', amountMinor: 1250, syncState: 'failed' }))
      await db.expenseShares.bulkPut([share('s-a', 'v1', 1250, '2026-11-07T09:00:00.000Z')])
      const mine = [wire(share('s-mine', 'v2', 1250))]
      const id = await refuse({ entity: 'expense', id: 'x1', changes: { shares: mine } })

      await failed.retry(id)

      expect((await mutationOf(id))?.changes).toEqual({ shares: mine })
    })

    it('a split edited after the refusal is the one that goes', async () => {
      hold()
      await db.expenses.put(expenseRecord({ id: 'x1', amountMinor: 1250, syncState: 'failed' }))
      const edited = share('s-new', 'v1', 1250, LATER)
      await db.expenseShares.put(edited)
      const id = await refuse({
        entity: 'expense',
        id: 'x1',
        changes: { shares: [wire(share('s-old', 'v2', 900))] },
      })
      await queue({ entity: 'expense', id: 'x1', changes: { shares: [wire(edited)] } })

      await failed.retry(id)

      expect((await mutationOf(id))?.changes).toEqual({ shares: [wire(edited)] })
    })

    it("a row that already reads as the server's sends the original values, not the server's", async () => {
      hold()
      await db.events.put(eventRecord({ title: 'Harbour walk' }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })

      await failed.retry(id)

      expect((await mutationOf(id))?.changes).toEqual({ title: 'Night walk' })
    })

    it('offline it only queues; the change leaves when the connection is back', async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
      const id = await refuse({ entity: 'task', id: 'k1', changes: { title: 'Pack' } })

      await failed.retry(id)

      expect((await db.outbox.get(id))?.state).toBe('pending')
      expect(api.calls).toEqual([])
    })

    it('an entry another tab already settled is left alone', async () => {
      hold()
      await expect(failed.retry('gone')).resolves.toBeUndefined()
      const id = await queue({ entity: 'task', id: 'k1', changes: { title: 'Pack' } })

      await failed.retry(id)

      expect((await db.outbox.get(id))?.state).toBe('pending')
    })

    it('an entry that is no mutation can be sent again as it is', async () => {
      hold()
      const entry = await outbox.enqueue({
        tripId: TRIP,
        kind: 'expense.create',
        payload: { a: 1 },
      })
      await outbox.markSyncing(entry.id)
      await outbox.reject(entry.id, 'Unsupported')

      await failed.retry(entry.id)

      expect(await db.outbox.get(entry.id)).toMatchObject({ state: 'pending', payload: { a: 1 } })
    })
  })

  /** The sequences of the review: what a change goes through between its refusal and the Retry. */
  describe('a retry never loses a change', () => {
    /** The row as an earlier version of the app left it: the server's values, marked as refused. */
    const overwritten = () => eventRecord({ syncState: 'failed' })
    const retryAndRefuseAgain = async (id: string) => {
      await failed.retry(id)
      await outbox.markSyncing(id)
      await outbox.reject(id, 'Refused')
    }

    it("over a row that holds the server's values the person's change goes, the second time too", async () => {
      hold()
      await db.events.put(overwritten())
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Mine' } })

      await retryAndRefuseAgain(id)
      await failed.retry(id)

      expect(await mutationOf(id)).toMatchObject({
        changes: { title: 'Mine' },
        changedAt: EARLIER,
      })
      expect(await db.events.get('e1')).toMatchObject({ title: 'Mine', syncState: 'pending' })
    })

    it('one an earlier version refused still goes with its value over a newer row, at its own time', async () => {
      hold()
      await db.events.put(eventRecord({ syncState: 'failed', updatedAt: LATER }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Mine' } })
      await db.outbox.update(id, { supersedes: undefined })

      await failed.retry(id)

      expect(await mutationOf(id)).toMatchObject({ changes: { title: 'Mine' }, changedAt: EARLIER })
      expect(await db.events.get('e1')).toMatchObject({ title: 'Mine', syncState: 'pending' })
    })

    it('with two refused changes on the row, retrying the first leaves the second its own value', async () => {
      hold()
      await db.events.put(overwritten())
      const title = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Mine' } })
      const notes = await refuse({ entity: 'event', id: 'e1', changes: { notes: 'Mine too' } })

      await failed.retry(title)
      await failed.retry(notes)

      expect((await mutationOf(notes))?.changes).toEqual({ notes: 'Mine too' })
      expect(await db.events.get('e1')).toMatchObject({ title: 'Mine', notes: 'Mine too' })
    })

    it('a fix the server accepted settles that field: what is left keeps its time and never the fixed value', async () => {
      await db.events.put(eventRecord({ title: 'Bad', notes: 'old', syncState: 'failed' }))
      const id = await refuse({
        entity: 'event',
        id: 'e1',
        changes: { title: 'Bad', notes: 'old' },
      })
      await queue({ entity: 'event', id: 'e1', changes: { title: 'Fixed' }, changedAt: LATER })
      await sync.push()
      // Another member changes both fields afterwards: the title is settled, so theirs shows.
      api.queuePullChanges({
        table: 'events',
        row: { ...toEventRecord(SERVER_EVENT), title: 'Theirs', notes: 'Theirs too' },
      })
      await sync.pull()
      expect((await db.events.get('e1'))?.title).toBe('Theirs')
      hold()

      await failed.retry(id)

      expect(await mutationOf(id)).toMatchObject({ changes: { notes: 'old' }, changedAt: EARLIER })
    })

    it('a fix of everything the refused change carried settles it: nothing is left to decide', async () => {
      await db.events.put(eventRecord({ title: 'Bad', syncState: 'failed' }))
      await refuse({ entity: 'event', id: 'e1', changes: { title: 'Bad' } })
      await queue({ entity: 'event', id: 'e1', changes: { title: 'Fixed' }, changedAt: LATER })

      await sync.push()

      expect(await db.outbox.count()).toBe(0)
      expect((await db.events.get('e1'))?.syncState).toBeUndefined()
    })

    it('a fix still queued: the retry carries it without claiming the other fields were edited', async () => {
      hold()
      await db.events.put(eventRecord({ title: 'Fixed', notes: 'old', syncState: 'failed' }))
      const id = await refuse({
        entity: 'event',
        id: 'e1',
        changes: { title: 'Bad', notes: 'old' },
      })
      const fix = await queue({
        entity: 'event',
        id: 'e1',
        changes: { title: 'Fixed' },
        changedAt: LATER,
      })

      await failed.retry(id)

      expect(await mutationOf(id)).toMatchObject({
        changes: { title: 'Fixed', notes: 'old' },
        changedAt: EARLIER,
      })
      expect(await mutationOf(fix)).toMatchObject({ changes: { title: 'Fixed' }, changedAt: LATER })
    })

    it('an expense in the base currency nobody touched is not an edit, whatever rate the device shows', async () => {
      hold()
      await db.expenses.put(
        expenseRecord({ id: 'x1', amountMinor: 1250, fxRate: '1', syncState: 'failed' })
      )
      const changes = { amountMinor: 1250, fxRate: null, fxSource: null, fxRateDate: null }
      const id = await refuse({ entity: 'expense', id: 'x1', changes })

      await failed.retry(id)

      expect(await mutationOf(id)).toMatchObject({ changes, changedAt: EARLIER })
    })

    it('an event that became a trip with legs goes with the times of its legs, not the refused one', async () => {
      hold()
      const leg = toSegmentRecord(blankSegment({ id: 'g1', tripId: TRIP, eventId: 'e1' }))
      const row = eventRecord({ startsLocal: leg.departsLocal, startTz: leg.departsTz })
      await db.events.put({ ...row, syncState: 'failed' })
      await db.segments.put(leg)
      const id = await refuse({
        entity: 'event',
        id: 'e1',
        changes: { kind: 'flight', startsLocal: '2027-03-28T02:30' },
      })

      await failed.retry(id)

      expect((await mutationOf(id))?.changes).toEqual({
        kind: 'flight',
        startsLocal: leg.departsLocal,
      })
      expect((await db.events.get('e1'))?.startsLocal).toBe(leg.departsLocal)
    })

    it("a split another member changed after the refusal is not taken for the person's", async () => {
      hold()
      await db.expenses.put(expenseRecord({ id: 'x1', amountMinor: 1250, syncState: 'failed' }))
      const mine = [wire(share('s-mine', 'v2', 1250))]
      const id = await refuse({ entity: 'expense', id: 'x1', changes: { shares: mine } })
      await db.expenseShares.put(share('s-theirs', 'v1', 1250, LATER))

      await failed.retry(id)

      expect((await mutationOf(id))?.changes).toEqual({ shares: mine })
      expect((await db.expenseShares.toArray()).map(wire)).toEqual(mine)
    })
  })

  it('a discard against a snapshot without the list of the row changes nothing: the row may be live', async () => {
    hold()
    serverHas({})
    const local = eventRecord({ title: 'Night walk', syncState: 'failed' })
    await db.events.put(local)
    const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })

    await expect(failed.discard(id)).rejects.toThrow()

    expect(await db.events.get('e1')).toEqual(local)
    expect((await db.outbox.get(id))?.state).toBe('failed')
  })

  describe('discard', () => {
    it("a refused edit leaves and the row shows the server's version again", async () => {
      serverHas({ events: [SERVER_EVENT] })
      await db.events.put(eventRecord({ title: 'Night walk', syncState: 'failed' }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })

      await failed.discard(id)

      expect(await db.outbox.count()).toBe(0)
      expect(await db.events.get('e1')).toEqual(toEventRecord(SERVER_EVENT))
    })

    it('other changes of the row keep their values, on their way or refused', async () => {
      hold()
      serverHas({ events: [SERVER_EVENT] })
      await db.events.put(
        eventRecord({ title: 'Night walk', notes: 'Mine', placeName: 'Pier', syncState: 'failed' })
      )
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      const notes = await refuse({ entity: 'event', id: 'e1', changes: { notes: 'Mine' } })
      await queue({ entity: 'event', id: 'e1', changes: { placeName: 'Pier' } })

      await failed.discard(id)

      expect(await db.events.get('e1')).toMatchObject({
        title: 'Harbour walk',
        notes: 'Mine',
        placeName: 'Pier',
        syncState: 'failed',
      })
      expect(await db.outbox.get(notes)).toBeDefined()
    })

    it('changes to other rows of the trip survive the snapshot', async () => {
      hold()
      const other = blankEvent({ id: 'e2', tripId: TRIP, title: 'Museum' })
      serverHas({ events: [SERVER_EVENT, other] })
      await db.events.put(eventRecord({ title: 'Night walk', syncState: 'failed' }))
      await db.events.put({ ...toEventRecord(other), title: 'Gallery', syncState: 'failed' })
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      await refuse({ entity: 'event', id: 'e2', changes: { title: 'Gallery' } })

      await failed.discard(id)

      expect(await db.events.get('e2')).toMatchObject({ title: 'Gallery', syncState: 'failed' })
    })

    it('a field an earlier change also carries goes back to that change', async () => {
      hold()
      serverHas({ events: [SERVER_EVENT] })
      await db.events.put(eventRecord({ title: 'Third', syncState: 'failed' }))
      await refuse({ entity: 'event', id: 'e1', changes: { title: 'Second' } })
      const last = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Third' } })

      await failed.discard(last)

      expect(await db.events.get('e1')).toMatchObject({ title: 'Second', syncState: 'failed' })
    })

    it('a refused create leaves the device with its legs, seats and their refused changes', async () => {
      hold()
      serverHas({ events: [] })
      await db.events.put(eventRecord({ syncState: 'failed' }))
      await db.segments.put({
        ...toSegmentRecord(blankSegment({ id: 'g1', tripId: TRIP, eventId: 'e1' })),
        syncState: 'failed',
      })
      await db.seats.put({
        id: 'seat-1',
        tripId: TRIP,
        segmentId: 'g1',
        travellerId: 'v1',
        seat: '1A',
        coach: null,
        ticketNumber: null,
        documentId: null,
        updatedAt: EARLIER,
        syncState: 'failed',
      })
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Harbour walk' } })
      await refuse({ entity: 'segment', id: 'g1', changes: { eventId: 'e1' } })
      await refuse({ entity: 'seat', id: 'seat-1', changes: { segmentId: 'g1' } })
      await refuse({ entity: 'event', id: 'e1', changes: { notes: 'An edit of it' } })
      const unrelated = await refuse({ entity: 'task', id: 'k1', changes: { title: 'Pack' } })

      await failed.discard(id)

      expect(await db.events.count()).toBe(0)
      expect(await db.segments.count()).toBe(0)
      expect(await db.seats.count()).toBe(0)
      expect((await db.outbox.toArray()).map((entry) => entry.id)).toEqual([unrelated])
    })

    it('a refused new expense takes its shares along', async () => {
      hold()
      serverHas({ expenses: [], expenseShares: [] })
      await db.expenses.put(expenseRecord({ id: 'x1', syncState: 'failed' }))
      await db.expenseShares.bulkPut([
        share('s1', 'v1', 1250),
        { ...share('s2', 'v1', 100), expenseId: 'x2' },
      ])
      const id = await refuse({ entity: 'expense', id: 'x1', changes: { amountMinor: 1250 } })

      await failed.discard(id)

      expect(await db.expenses.count()).toBe(0)
      expect((await db.expenseShares.toArray()).map((row) => row.id)).toEqual(['s2'])
    })

    it('a refused leg gives its event back the start and end of the server', async () => {
      hold()
      serverHas({ events: [SERVER_EVENT], segments: [] })
      await db.events.put(eventRecord({ startsLocal: '2027-01-23T06:00' }))
      await db.segments.put(
        toSegmentRecord(blankSegment({ id: 'g1', tripId: TRIP, eventId: 'e1' }))
      )
      const id = await refuse({ entity: 'segment', id: 'g1', changes: { eventId: 'e1' } })

      await failed.discard(id)

      expect(await db.segments.count()).toBe(0)
      expect(await db.events.get('e1')).toMatchObject({
        startsLocal: '2027-01-21T09:00',
        startsOn: '2027-01-21',
      })
    })

    it('a later edit of a row whose create is still refused leaves the row on the device', async () => {
      hold()
      serverHas({ events: [] })
      await db.events.put(eventRecord({ title: 'Renamed', syncState: 'failed' }))
      const create = await refuse({
        entity: 'event',
        id: 'e1',
        changes: { kind: 'other', title: 'Harbour walk' },
      })
      const edit = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Renamed' } })

      await failed.discard(edit)

      expect(await db.events.get('e1')).toMatchObject({
        title: 'Harbour walk',
        syncState: 'failed',
      })
      expect((await db.outbox.toArray()).map((entry) => entry.id)).toEqual([create])
    })

    it('a refused delete brings the row back, legs included', async () => {
      const leg = blankSegment({ id: 'g1', tripId: TRIP, eventId: 'e1' })
      serverHas({ events: [SERVER_EVENT], segments: [leg] })
      const id = await refuse({ entity: 'event', id: 'e1', op: 'delete' })

      await failed.discard(id)

      expect(await db.events.get('e1')).toEqual(toEventRecord(SERVER_EVENT))
      expect(await db.segments.get('g1')).toEqual(toSegmentRecord(leg))
    })

    it('a refused delete brings the row back with the refused edit that came before it', async () => {
      hold()
      serverHas({ events: [SERVER_EVENT] })
      await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      const id = await refuse({ entity: 'event', id: 'e1', op: 'delete' })

      await failed.discard(id)

      expect(await db.events.get('e1')).toMatchObject({ title: 'Night walk', syncState: 'failed' })
    })

    it("a refused split gives way to the server's", async () => {
      const { syncState, ...stored } = { ...share('s-server', 'v1', 1250), syncState: undefined }
      void syncState
      serverHas({
        expenses: [expenseRow({ id: 'x1' })],
        expenseShares: [{ ...stored, deletedAt: null }],
      })
      await db.expenses.put(expenseRecord({ id: 'x1', syncState: 'failed' }))
      await db.expenseShares.put(share('s-mine', 'v2', 1250))
      const id = await refuse({
        entity: 'expense',
        id: 'x1',
        changes: { shares: [wire(share('s-mine', 'v2', 1250))] },
      })

      await failed.discard(id)

      expect(await db.expenseShares.toArray()).toEqual([stored])
    })

    it('with no answer from the server nothing is lost', async () => {
      fakes.trips.failWith = new TypeError('Failed to fetch')
      const local = eventRecord({ title: 'Night walk', syncState: 'failed' })
      await db.events.put(local)
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })

      await expect(failed.discard(id)).rejects.toThrow('Failed to fetch')

      expect((await db.outbox.get(id))?.state).toBe('failed')
      expect(await db.events.get('e1')).toEqual(local)
    })

    it('a pull that lands while the snapshot travels makes it ask again, so nothing newer is overwritten', async () => {
      hold()
      const meta = TestBed.inject(MetaStore)
      await meta.set(META_CURSOR, 'before')
      const newer = blankEvent({ id: 'e2', tripId: TRIP, title: 'New title' })
      serverHas({ events: [SERVER_EVENT, { ...newer, title: 'Old title' }] })
      await db.events.put(eventRecord({ title: 'Night walk', syncState: 'failed' }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      const answer = fakes.trips.snapshot.bind(fakes.trips)
      vi.spyOn(fakes.trips, 'snapshot').mockImplementationOnce(async (tripId) => {
        const stale = await answer(tripId)
        await db.events.put(toEventRecord(newer))
        await meta.set(META_CURSOR, 'after')
        serverHas({ events: [SERVER_EVENT, newer] })
        return stale
      })

      await failed.discard(id)

      expect(fakes.trips.snapshot).toHaveBeenCalledTimes(2)
      expect((await db.events.get('e2'))?.title).toBe('New title')
      expect((await db.events.get('e1'))?.title).toBe('Harbour walk')
    })

    it('a change retried while the snapshot travels is not dropped', async () => {
      hold()
      serverHas({ events: [SERVER_EVENT] })
      await db.events.put(eventRecord({ title: 'Night walk', syncState: 'failed' }))
      const id = await refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
      const answer = fakes.trips.snapshot.bind(fakes.trips)
      vi.spyOn(fakes.trips, 'snapshot').mockImplementationOnce(async (tripId) => {
        await failed.retry(id)
        return answer(tripId)
      })

      await failed.discard(id)

      expect((await db.outbox.get(id))?.state).toBe('pending')
      expect((await db.events.get('e1'))?.title).toBe('Night walk')
    })

    it('a change to a trip that is no longer ours just leaves', async () => {
      hold()
      const id = await refuse({ entity: 'task', id: 'k1', changes: { title: 'Pack' } })

      await failed.discard(id)

      expect(await db.outbox.count()).toBe(0)
    })

    it('an entry that is no mutation leaves without asking the server', async () => {
      const entry = await outbox.enqueue({ tripId: TRIP, kind: 'expense.create', payload: {} })
      await outbox.markSyncing(entry.id)
      await outbox.reject(entry.id, 'Unsupported')

      await failed.discard(entry.id)

      expect(await db.outbox.count()).toBe(0)
      expect(fakes.trips.calls).toEqual([])
    })

    it('a tag refused on a document takes the print task the device made for it', async () => {
      hold()
      const task: TaskRecord = {
        id: 'k-print',
        tripId: TRIP,
        eventId: null,
        title: 'Entry pass',
        titleKey: 'print_document',
        notes: null,
        dueOn: null,
        priority: 'normal',
        doneAt: null,
        doneBy: null,
        origin: 'document',
        sourceDocumentId: 'd1',
        templateItemKey: null,
        updatedAt: TEST_NOW,
        syncState: 'pending',
      }
      await db.tasks.put(task)
      serverHas({ documents: [], tasks: [] })
      const id = await refuse({ entity: 'document', id: 'd1', changes: { tags: ['print'] } })

      await failed.discard(id)

      expect(await db.tasks.count()).toBe(0)
    })
  })
})
