import { TestBed } from '@angular/core/testing'
import type { SyncPushEntity } from '@monkitrips/shared'
import { documentRow } from '../testing/fake-documents-api'
import { DEMO_TRIP_RECORD, placedEvent } from '../testing/fake-trip-content'
import { defaultCategoryRecords, expenseRecord } from '../testing/money-fixtures'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../testing/offline-testing'
import { taskFixture } from '../testing/task-fixtures'
import type { MonkiTripsDb } from './core/offline/db'
import { toDocumentRecord } from './core/offline/document-record'
import { DocumentsStore } from './core/offline/documents.store'
import { toEventRecord } from './core/offline/event-record'
import { outboxMutation } from './core/offline/mutation'
import { OutboxStore } from './core/offline/outbox.store'
import { TravellersStore } from './core/offline/travellers.store'
import { TripContentStore } from './core/offline/trip-content.store'
import { EmergencyStore } from './features/emergency/emergency.store'
import { MoneyStore } from './features/money/money.store'
import { TasksStore } from './features/tasks/tasks.store'

const TRIP = DEMO_TRIP_RECORD.id

/**
 * Every store says when an edit is of a row the server already had
 * (`existing`), so the server never makes a new row out of it. An edit of a
 * row made on this device says nothing until the server took that row.
 */
describe('Edits of rows the server had', () => {
  let db: MonkiTripsDb

  beforeEach(async () => {
    // Offline: what is queued stays in the outbox for the specs to read.
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    db = freshOfflineDb()
    TestBed.configureTestingModule({ providers: provideOfflineTesting({ db }) })
    await db.trips.put(DEMO_TRIP_RECORD)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  const queued = async () => (await db.outbox.toArray()).map((entry) => outboxMutation(entry))
  const flags = async () => (await queued()).map((mutation) => mutation?.existing)

  const edits: Partial<Record<SyncPushEntity, () => Promise<unknown>>> = {
    trip: () =>
      TestBed.inject(TripContentStore).upsert({
        tripId: TRIP,
        entity: 'trip',
        id: TRIP,
        changes: { name: 'Renamed' },
      }),
    event: async () => {
      await db.events.put(toEventRecord(placedEvent('2027-01-21T10:00', 'UTC', { id: 'e1' })))
      await TestBed.inject(TripContentStore).upsert({
        tripId: TRIP,
        entity: 'event',
        id: 'e1',
        changes: { title: 'Renamed' },
      })
    },
    traveller: async () => {
      await db.travellers.put({
        id: 'v1',
        tripId: TRIP,
        displayName: 'Guest',
        userId: null,
        position: 0,
        updatedAt: 'x',
      })
      await TestBed.inject(TravellersStore).rename('v1', 'Captain')
    },
    document: async () => {
      await db.docs.put(toDocumentRecord(documentRow({ id: 'd1' })))
      await TestBed.inject(DocumentsStore).update('d1', { title: 'Renamed' })
    },
    task: async () => {
      await db.tasks.put(taskFixture({ id: 'k1' }))
      await TestBed.inject(TasksStore).update('k1', { title: 'Renamed' })
    },
    expense: async () => {
      await db.expenses.put(expenseRecord({ id: 'x1', tripId: TRIP }))
      await TestBed.inject(MoneyStore).update('x1', { description: 'Renamed' }, 'AUD')
    },
    budget_category: async () => {
      const [category] = defaultCategoryRecords()
      await db.budgetCategories.put(category)
      await TestBed.inject(MoneyStore).setCategoryBudget(category.id, 100)
    },
    emergency: async () => {
      await db.emergency.put({
        id: TRIP,
        tripId: TRIP,
        content: {},
        schemaVersion: 1,
        updatedAt: 'x',
      })
      await TestBed.inject(EmergencyStore).save(TRIP, { contacts: [], notes: 'Allergies' })
    },
  }

  it.each(Object.entries(edits))('an edit of a %s says so', async (entity, edit) => {
    await edit()

    expect(await queued()).toEqual([expect.objectContaining({ entity, existing: true })])
  })

  it('a creation never does, nor the edits made before the server took it', async () => {
    const tasks = TestBed.inject(TasksStore)
    const travellers = TestBed.inject(TravellersStore)
    const task = await tasks.add({ tripId: TRIP, title: 'Pack' })
    await tasks.update(task.id, { title: 'Pack light' })
    await tasks.setDone(task.id, true)
    const person = await travellers.add(TRIP, 'Guest')
    await travellers.rename(person.id, 'Captain')
    const link = await TestBed.inject(DocumentsStore).addLink({
      tripId: TRIP,
      eventId: null,
      title: 'Map',
      url: 'https://example.com/map',
      tags: [],
    })
    await TestBed.inject(DocumentsStore).update(link.id, { title: 'City map' })
    await TestBed.inject(EmergencyStore).save(TRIP, { contacts: [], notes: 'One' })
    await TestBed.inject(EmergencyStore).save(TRIP, { contacts: [], notes: 'Two' })

    expect(await flags()).toEqual(Array.from({ length: 9 }, () => undefined))
  })

  it('nor the edit of a row whose creation the server refused', async () => {
    const outbox = TestBed.inject(OutboxStore)
    const tasks = TestBed.inject(TasksStore)
    const task = await tasks.add({ tripId: TRIP, title: 'Pack' })
    const [creation] = await db.outbox.toArray()
    await outbox.markSyncing(creation.id)
    await outbox.reject(creation.id, 'Refused')
    await db.tasks.update(task.id, { syncState: 'failed' })

    await tasks.update(task.id, { title: 'Pack light' })

    expect(await flags()).toEqual([undefined, undefined])
  })

  it('a second edit says it too while the first one waits', async () => {
    await edits.task!()
    await TestBed.inject(TasksStore).setDone('k1', true)

    expect(await flags()).toEqual([true, true])
  })

  it("not the edit of a print task the device made up before the server's arrives", async () => {
    await db.tasks.put(taskFixture({ id: 'k1', origin: 'document', syncState: 'pending' }))

    await TestBed.inject(TasksStore).setDone('k1', true)

    expect(await flags()).toEqual([undefined])
  })
})
