import { TestBed } from '@angular/core/testing'
import {
  TEST_NOW,
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { taskFixture } from '../../../testing/task-fixtures'
import type { MonkiTripsDb } from '../../core/offline/db'
import { TasksStore } from './tasks.store'

describe('TasksStore', () => {
  let db: MonkiTripsDb
  let store: TasksStore

  beforeEach(() => {
    // Offline: what is queued stays in the outbox for the specs to read.
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    db = freshOfflineDb()
    TestBed.configureTestingModule({ providers: provideOfflineTesting({ db }) })
    store = TestBed.inject(TasksStore)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  it('a deleted task leaves the device and one deletion is queued for its trip', async () => {
    await db.tasks.bulkPut([
      taskFixture({ id: 'k1', tripId: 'trip-2' }),
      taskFixture({ id: 'k2', tripId: 'trip-2' }),
    ])

    await store.remove('k1')

    expect(await db.tasks.toCollection().primaryKeys()).toEqual(['k2'])
    const queued = await db.outbox.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({
      tripId: 'trip-2',
      kind: 'task.delete',
      state: 'pending',
      payload: { entity: 'task', op: 'delete', id: 'k1', changes: {}, changedAt: TEST_NOW },
    })
  })

  it('deleting a task that already left the device changes nothing and queues nothing', async () => {
    await db.tasks.put(taskFixture({ id: 'k1' }))

    await store.remove('gone')

    expect(await db.tasks.toCollection().primaryKeys()).toEqual(['k1'])
    expect(await db.outbox.count()).toBe(0)
  })

  it('a deletion that cannot be queued leaves the task where it was', async () => {
    await db.tasks.put(taskFixture({ id: 'k1' }))
    vi.spyOn(db.outbox, 'add').mockRejectedValue(new Error('no space left'))
    vi.spyOn(db.outbox, 'put').mockRejectedValue(new Error('no space left'))

    await expect(store.remove('k1')).rejects.toThrow('no space left')

    expect(await db.tasks.get('k1')).toBeDefined()
    expect(await db.outbox.count()).toBe(0)
  })
})
