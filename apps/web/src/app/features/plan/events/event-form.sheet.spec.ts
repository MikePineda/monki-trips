import 'fake-indexeddb/auto'
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog'
import { TestBed } from '@angular/core/testing'
import { provideRouter } from '@angular/router'
import { apiFakes, provideApiTesting } from '../../../../testing/api-testing'
import { DEMO_TRIP_ID, DEMO_TRIP_RECORD, placedEvent } from '../../../../testing/fake-trip-content'
import { i18nTesting } from '../../../../testing/i18n-testing'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../../testing/offline-testing'
import { settle } from '../../../../testing/settle'
import type { MonkiTripsDb } from '../../../core/offline/db'
import { toEventRecord } from '../../../core/offline/event-record'
import { outboxMutation } from '../../../core/offline/mutation'
import type { EventRecord } from '../../../core/offline/records'
import { EventFormSheet, type EventFormData } from './event-form.sheet'

const INN = toEventRecord(
  placedEvent('2027-01-20T15:00', 'Asia/Bangkok', {
    id: 'inn',
    kind: 'lodging',
    title: 'Harbour Inn',
    endsLocal: '2027-01-22T11:00',
    endTz: null,
  })
)

describe('EventFormSheet', () => {
  let db: MonkiTripsDb
  let closed: number

  beforeEach(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    db = freshOfflineDb()
    closed = 0
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  async function render(event: EventRecord) {
    const data: EventFormData = {
      tripId: DEMO_TRIP_ID,
      trip: DEMO_TRIP_RECORD,
      stops: [],
      travellers: [],
      event,
    }
    TestBed.configureTestingModule({
      imports: [EventFormSheet, i18nTesting()],
      providers: [
        ...provideOfflineTesting({ db }),
        ...provideApiTesting(apiFakes()),
        provideRouter([]),
        { provide: DIALOG_DATA, useValue: data },
        { provide: DialogRef, useValue: { close: () => (closed += 1) } },
      ],
    })
    await db.trips.put(DEMO_TRIP_RECORD)
    await db.events.put(event)
    const fixture = TestBed.createComponent(EventFormSheet)
    fixture.detectChanges()
    await settle(fixture)
    const host = fixture.nativeElement as HTMLElement
    const field = (name: string) =>
      host.querySelector<HTMLInputElement>(`[data-testid="events.form.${name}"]`)!
    return {
      field,
      error: (name: string) =>
        field(name).closest('mk-field')?.querySelector('.mk-field__error')?.textContent?.trim(),
      fill: async (name: string, value: string) => {
        field(name).value = value
        field(name).dispatchEvent(new Event('input'))
        await settle(fixture)
      },
      submit: async () => {
        field('submit').click()
        await settle(fixture, 6)
      },
      /** Submits and waits for the sheet to close, which it does once the change is stored. */
      save: async () => {
        field('submit').click()
        await vi.waitFor(() => expect(closed).toBe(1))
      },
      queued: async () => (await db.outbox.toArray()).map((row) => outboxMutation(row)?.changes),
    }
  }

  it('takes the phone of a lodging and queues it as written', async () => {
    const { field, fill, save, queued } = await render(INN)
    expect(field('phone').type).toBe('tel')
    expect(field('phone').closest('label')?.textContent).toContain('Phone')

    await fill('phone', ' +1 555 0100 ext. 12 ')
    await save()

    expect(await queued()).toEqual([{ phone: '+1 555 0100 ext. 12' }])
    expect((await db.events.get('inn'))?.phone).toBe('+1 555 0100 ext. 12')
    expect(closed).toBe(1)
  })

  it('an emptied phone is sent as null', async () => {
    const { fill, save, queued } = await render({ ...INN, phone: '+1 555 0100' })

    await fill('phone', '')
    await save()

    expect(await queued()).toEqual([{ phone: null }])
  })

  it('refuses half a coordinate pair or one off the globe, like a stop does', async () => {
    const { error, fill, save, submit, queued } = await render(INN)

    await fill('lng', '-180.5')
    await submit()

    expect(error('lat')).toBe('This field is required')
    expect(error('lng')).toBe('The minimum is -180')
    expect(await queued()).toEqual([])

    await fill('lat', '10.25')
    await fill('lng', '120.75')
    await save()

    expect(await queued()).toEqual([{ lat: 10.25, lng: 120.75 }])
  })

  it('a row saved before phones existed never sends one, so a newer number survives the edit', async () => {
    const { phone, ...older } = INN
    void phone
    const { fill, save, queued } = await render(older as EventRecord)

    await fill('title', 'Harbour Inn and Baths')
    await save()

    expect(await queued()).toEqual([{ title: 'Harbour Inn and Baths' }])
  })
})
