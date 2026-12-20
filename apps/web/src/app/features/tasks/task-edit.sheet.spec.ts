import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog'
import { TestBed } from '@angular/core/testing'
import { i18nTesting } from '../../../testing/i18n-testing'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { settle } from '../../../testing/settle'
import { taskFixture } from '../../../testing/task-fixtures'
import type { MonkiTripsDb } from '../../core/offline/db'
import { TaskEditSheet, type TaskEditData, type TaskEditResult } from './task-edit.sheet'
import { TasksStore } from './tasks.store'

describe('TaskEditSheet', () => {
  const task = taskFixture({ id: 'k1' })
  let db: MonkiTripsDb
  let closed: TaskEditResult[]

  beforeEach(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    db = freshOfflineDb()
    closed = []
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await resetOfflineTesting(db)
  })

  async function render() {
    const data: TaskEditData = { task, events: [] }
    TestBed.configureTestingModule({
      imports: [TaskEditSheet, i18nTesting()],
      providers: [
        ...provideOfflineTesting({ db }),
        { provide: DIALOG_DATA, useValue: data },
        {
          provide: DialogRef,
          useValue: { close: (result: TaskEditResult) => closed.push(result) },
        },
      ],
    })
    await db.tasks.put(task)
    const fixture = TestBed.createComponent(TaskEditSheet)
    fixture.detectChanges()
    await settle(fixture)
    const host = fixture.nativeElement as HTMLElement
    const find = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
    return {
      find,
      pressDelete: async () => {
        find('tasks.edit.delete')!.click()
        await settle(fixture)
      },
    }
  }

  it('deleting closes the sheet with the task, so the page can offer undo', async () => {
    const { pressDelete } = await render()

    await pressDelete()

    await vi.waitFor(() => expect(closed).toEqual([{ outcome: 'deleted', task }]))
    expect(await db.tasks.get('k1')).toBeUndefined()
  })

  it('a deletion that fails says so, keeps the sheet open and can be tried again', async () => {
    const { find, pressDelete } = await render()
    const remove = vi
      .spyOn(TestBed.inject(TasksStore), 'remove')
      .mockRejectedValueOnce(new Error('no space left'))

    await pressDelete()

    const alert = find('tasks.edit.deleteFailed')
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(alert?.textContent?.trim()).toBe('The task was not deleted. Try again.')
    expect(closed).toEqual([])
    expect(find('tasks.edit.delete')!.disabled).toBe(false)

    await pressDelete()

    expect(remove).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(closed).toHaveLength(1))
    expect(find('tasks.edit.deleteFailed')).toBeNull()
  })
})
