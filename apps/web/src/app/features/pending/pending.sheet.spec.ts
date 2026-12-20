import { Dialog } from '@angular/cdk/dialog'
import { TestBed } from '@angular/core/testing'
import { Router, provideRouter } from '@angular/router'
import { TranslocoService } from '@jsverse/transloco'
import { apiFakes, provideApiTesting, type ApiFakes } from '../../../testing/api-testing'
import { blankEvent, blankSegment } from '../../../testing/fake-trip-content'
import { fakeTrip } from '../../../testing/fake-trips-api'
import { i18nTesting } from '../../../testing/i18n-testing'
import { defaultCategoryRecords, expenseRecord } from '../../../testing/money-fixtures'
import {
  TestClock,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import type { MonkiTripsDb } from '../../core/offline/db'
import { toEventRecord } from '../../core/offline/event-record'
import type { OutboxMutation } from '../../core/offline/mutation'
import { OnlineStore } from '../../core/offline/online.store'
import { OutboxStore } from '../../core/offline/outbox.store'
import { toSegmentRecord } from '../../core/offline/segment-record'
import { SyncService } from '../../core/offline/sync.service'
import { SheetService } from '../../shared/ui/sheet/sheet.service'
import { PendingSheet } from './pending.sheet'

const TRIP = 'trip-1'
const EVENT = blankEvent({ id: 'e1', tripId: TRIP, title: 'Harbour walk' })

describe('PendingSheet', () => {
  let db: MonkiTripsDb
  let clock: TestClock
  let fakes: ApiFakes
  let outbox: OutboxStore

  beforeEach(async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    db = freshOfflineDb()
    clock = new TestClock()
    fakes = apiFakes()
    fakes.trips.trips = [{ ...fakeTrip({ id: TRIP }), role: 'owner', memberCount: 1 }]
    fakes.trips.contentByTrip.set(TRIP, { events: [EVENT] })
    TestBed.configureTestingModule({
      imports: [i18nTesting()],
      providers: [
        ...provideOfflineTesting({ db, clock }),
        ...provideApiTesting(fakes),
        provideRouter([{ path: '**', children: [] }]),
      ],
    })
    outbox = TestBed.inject(OutboxStore)
    vi.spyOn(TestBed.inject(SyncService), 'requestSync').mockImplementation(() => undefined)
    await db.trips.put({
      id: TRIP,
      name: 'Demo loop',
      startDate: '2027-01-20',
      endDate: '2027-01-24',
      baseCurrency: 'EUR',
      updatedAt: 'x',
    })
  })

  afterEach(async () => {
    TestBed.inject(Dialog).closeAll()
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  async function refuse(
    mutation: Partial<OutboxMutation> & Pick<OutboxMutation, 'entity' | 'id'>,
    message = 'Not valid'
  ): Promise<string> {
    clock.advance(1)
    const entry = await outbox.enqueueMutation(db, TRIP, {
      op: 'upsert',
      changes: {},
      changedAt: clock.now,
      ...mutation,
    })
    await outbox.markSyncing(entry.id)
    await outbox.reject(entry.id, message)
    return entry.id
  }

  async function refusedEdit(): Promise<string> {
    await db.events.put({ ...toEventRecord(EVENT), title: 'Night walk', syncState: 'failed' })
    return refuse({ entity: 'event', id: 'e1', changes: { title: 'Night walk' } })
  }

  const all = (testId: string) => [
    ...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
  ]
  const texts = (testId: string) => all(testId).map((element) => element.textContent?.trim())
  const press = (testId: string) => all(testId)[0]!.click()

  async function open(count: number) {
    const ref = TestBed.inject(SheetService).open(PendingSheet)
    await vi.waitFor(() => expect(all('pending.item')).toHaveLength(count))
    return ref
  }

  it('lists every refused change oldest first: what changed, where, and what the server said', async () => {
    await refusedEdit()
    await db.expenses.put(
      expenseRecord({ id: 'x1', amountMinor: 1250, currency: 'EUR', description: null })
    )
    await refuse({ entity: 'expense', id: 'x1', changes: { amountMinor: 1250 } }, 'No category')
    await refuse({ entity: 'task', id: 'k1', op: 'delete' }, '')

    await open(3)

    expect(texts('pending.item.name')).toEqual(['Night walk', '€12.50', 'Task'])
    expect(texts('pending.item.what')).toEqual([
      'Event · Change · Demo loop',
      'Expense · Change · Demo loop',
      'Task · Deletion · Demo loop',
    ])
    expect(texts('pending.item.message')).toEqual([
      'Not valid',
      'No category',
      'The server gave no reason.',
    ])
  })

  it('speaks Spanish too, a default category included', async () => {
    TestBed.inject(TranslocoService).setActiveLang('es')
    const food = defaultCategoryRecords(TRIP).find((category) => category.key === 'food')!
    await db.budgetCategories.put(food)
    await refuse({ entity: 'budget_category', id: food.id, changes: { plannedMinor: 1 } })

    await open(1)

    expect(texts('pending.item.name')).toEqual(['Comida'])
    expect(texts('pending.item.what')).toEqual(['Categoría del presupuesto · Cambio · Demo loop'])
  })

  it('is a dialog named by its title, whose rows are a list with buttons told apart by name', async () => {
    await refusedEdit()
    await open(1)

    const dialog = document.querySelector('[role="dialog"]')!
    const label = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')
    expect(dialog.getAttribute('aria-label') ?? label?.textContent?.trim()).toBe('Pending')
    expect(all('pending.list')[0]!.getAttribute('role')).toBe('list')
    expect(all('pending.item')[0]!.getAttribute('role')).toBe('listitem')
    expect(all('pending.retry')[0]!.getAttribute('aria-label')).toBe('Retry: Night walk')
    expect(all('pending.discard')[0]!.getAttribute('aria-label')).toBe('Discard: Night walk')
    expect(all('pending.open')[0]!.getAttribute('aria-label')).toBe('Open: Night walk')
  })

  it("Open closes the sheet and goes to the row's screen", async () => {
    await refusedEdit()
    await open(1)

    press('pending.open')

    await vi.waitFor(() => {
      expect(TestBed.inject(Router).url).toBe('/t/trip-1/plan/e/e1')
      expect(all('pending.item')).toHaveLength(0)
    })
  })

  it('a leg opens its event', async () => {
    await db.segments.put(toSegmentRecord(blankSegment({ id: 'g1', tripId: TRIP, eventId: 'e7' })))
    await refuse({ entity: 'segment', id: 'g1', changes: { seat: 'x' } })

    await open(1)

    expect(all('pending.open')[0]!.getAttribute('href')).toBe('/t/trip-1/plan/e/e7')
  })

  it('there is no Open for a deletion or for a row that is not on the device', async () => {
    await db.events.put(toEventRecord(EVENT))
    await refuse({ entity: 'event', id: 'e1', op: 'delete' })
    await refuse({ entity: 'event', id: 'gone', changes: { title: 'x' } })

    await open(2)

    expect(all('pending.open')).toEqual([])
  })

  it('an entry the app cannot read is listed and can be discarded', async () => {
    const entry = await outbox.enqueue({ tripId: TRIP, kind: 'expense.create', payload: {} })
    await outbox.markSyncing(entry.id)
    await outbox.reject(entry.id, 'Unsupported')
    await open(1)
    expect(texts('pending.item.name')).toEqual(['Change'])

    press('pending.discard')
    await vi.waitFor(() => expect(all('ui.confirm.confirm')).toHaveLength(1))
    press('ui.confirm.confirm')

    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
  })

  it('Retry queues the change again; its row leaves and the focus stays in the sheet', async () => {
    const first = await refusedEdit()
    await refuse({ entity: 'task', id: 'k1', changes: { title: 'Pack' } })
    await open(2)
    all('pending.retry')[0]!.focus()

    press('pending.retry')

    await vi.waitFor(() => expect(all('pending.item')).toHaveLength(1))
    expect((await db.outbox.get(first))?.state).toBe('pending')
    await vi.waitFor(() => expect(document.activeElement).toBe(all('pending.intro')[0]))
  })

  it('closes itself once nothing is left to decide', async () => {
    await refusedEdit()
    const ref = await open(1)
    const closed = vi.fn()
    ref.closed.subscribe(closed)

    press('pending.retry')

    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce())
  })

  it('Discard asks first; "cancel" leaves everything as it was', async () => {
    const id = await refusedEdit()
    await open(1)

    press('pending.discard')
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('“Night walk” goes back to the version')
    )
    press('ui.confirm.cancel')

    await vi.waitFor(() => expect(all('ui.confirm.cancel')).toHaveLength(0))
    expect((await db.outbox.get(id))?.state).toBe('failed')
    expect((await db.events.get('e1'))?.title).toBe('Night walk')
  })

  it("a confirmed Discard puts the server's version back", async () => {
    await refusedEdit()
    await open(1)

    press('pending.discard')
    await vi.waitFor(() => expect(all('ui.confirm.confirm')).toHaveLength(1))
    press('ui.confirm.confirm')

    await vi.waitFor(async () => {
      expect(await db.outbox.count()).toBe(0)
      expect((await db.events.get('e1'))?.title).toBe('Harbour walk')
    })
  })

  it('a Discard the server does not answer says so and keeps the change', async () => {
    const id = await refusedEdit()
    fakes.trips.failWith = new TypeError('Failed to fetch')
    await open(1)

    press('pending.discard')
    await vi.waitFor(() => expect(all('ui.confirm.confirm')).toHaveLength(1))
    press('ui.confirm.confirm')

    await vi.waitFor(() => expect(all('pending.discardFailed')).toHaveLength(1))
    expect(all('pending.discardFailed')[0]!.getAttribute('role')).toBe('alert')
    expect((await db.outbox.get(id))?.state).toBe('failed')
    expect(all('pending.discard')[0]!.hasAttribute('disabled')).toBe(false)
  })

  it('offline Discard is off and says why, while Retry still queues', async () => {
    const id = await refusedEdit()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    expect(TestBed.inject(OnlineStore).online()).toBe(false)
    await open(1)

    const discard = all('pending.discard')[0] as HTMLButtonElement
    expect(discard.disabled).toBe(true)
    const reason = document.getElementById(discard.getAttribute('aria-describedby')!)
    expect(reason?.textContent).toContain('discarding has to wait')

    press('pending.retry')
    await vi.waitFor(async () => expect((await db.outbox.get(id))?.state).toBe('pending'))
  })
})
