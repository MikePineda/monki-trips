import 'fake-indexeddb/auto'
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog'
import { TestBed } from '@angular/core/testing'
import { provideRouter } from '@angular/router'
import { apiFakes, provideApiTesting } from '../../../testing/api-testing'
import { DEMO_TRIP_ID, blankStop } from '../../../testing/fake-trip-content'
import { i18nTesting } from '../../../testing/i18n-testing'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { settle } from '../../../testing/settle'
import type { MonkiTripsDb } from '../../core/offline/db'
import { outboxMutation } from '../../core/offline/mutation'
import type { StopRecord } from '../../core/offline/records'
import { toStopRecord } from '../../core/offline/stop-record'
import { StopSheet, type StopSheetData } from './stop.sheet'

describe('StopSheet', () => {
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

  async function render(stop?: StopRecord) {
    const data: StopSheetData = {
      tripId: DEMO_TRIP_ID,
      stop,
      defaultTz: 'Asia/Bangkok',
      nextPosition: 1,
    }
    TestBed.configureTestingModule({
      imports: [StopSheet, i18nTesting()],
      providers: [
        ...provideOfflineTesting({ db }),
        ...provideApiTesting(apiFakes()),
        provideRouter([]),
        { provide: DIALOG_DATA, useValue: data },
        { provide: DialogRef, useValue: { close: () => (closed += 1) } },
      ],
    })
    if (stop) await db.stops.put(stop)
    const fixture = TestBed.createComponent(StopSheet)
    fixture.detectChanges()
    await settle(fixture)
    const host = fixture.nativeElement as HTMLElement
    const field = (name: string) =>
      host.querySelector<HTMLInputElement>(`[data-testid="trip.stop.${name}"]`)!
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

  it('a new stop takes its coordinates, so the map and the weather can place it', async () => {
    const { fill, save, queued } = await render()

    await fill('name', 'Port Vellmar')
    await fill('lat', '-10.25')
    await fill('lng', '120.75')
    await save()

    expect(await queued()).toEqual([
      expect.objectContaining({ name: 'Port Vellmar', lat: -10.25, lng: 120.75, position: 1 }),
    ])
    expect(await db.stops.toArray()).toMatchObject([{ lat: -10.25, lng: 120.75 }])
    expect(closed).toBe(1)
  })

  it('shows the stored pair, and clearing both sends nulls', async () => {
    const { field, fill, save, queued } = await render(
      toStopRecord(blankStop({ lat: 10.25, lng: 0 }))
    )
    expect([field('lat').value, field('lng').value]).toEqual(['10.25', '0'])

    await fill('lat', '')
    await fill('lng', '')
    await save()

    expect(await queued()).toEqual([{ lat: null, lng: null }])
  })

  it('half a pair or one off the globe is explained and nothing is queued', async () => {
    const { error, fill, submit, queued } = await render(toStopRecord(blankStop()))

    await fill('lat', '91')
    await submit()

    expect(error('lat')).toBe('The maximum is 90')
    expect(error('lng')).toBe('This field is required')
    expect(await queued()).toEqual([])
    expect(closed).toBe(0)
  })
})
