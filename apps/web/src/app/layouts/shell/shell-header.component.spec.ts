import { Dialog } from '@angular/cdk/dialog'
import { TestBed } from '@angular/core/testing'
import { provideRouter } from '@angular/router'
import { apiFakes, provideApiTesting } from '../../../testing/api-testing'
import { i18nTesting } from '../../../testing/i18n-testing'
import {
  freshOfflineDb,
  provideOfflineTesting,
  resetOfflineTesting,
} from '../../../testing/offline-testing'
import { providePwaTesting } from '../../../testing/pwa-testing'
import type { MonkiTripsDb } from '../../core/offline/db'
import { OutboxStore } from '../../core/offline/outbox.store'
import { ShellHeaderComponent } from './shell-header.component'

describe('ShellHeaderComponent', () => {
  let db: MonkiTripsDb
  let outbox: OutboxStore

  beforeEach(() => {
    db = freshOfflineDb()
    TestBed.configureTestingModule({
      imports: [ShellHeaderComponent, i18nTesting()],
      providers: [
        ...provideOfflineTesting({ db }),
        ...provideApiTesting(apiFakes()),
        providePwaTesting(),
        provideRouter([]),
      ],
    })
    outbox = TestBed.inject(OutboxStore)
  })

  afterEach(async () => {
    TestBed.inject(Dialog).closeAll()
    document.querySelector('[data-spec-host]')?.remove()
    await resetOfflineTesting(db)
  })

  async function withRefusedChange() {
    const entry = await outbox.enqueue({ tripId: 't1', kind: 'task.toggle', payload: {} })
    await outbox.markSyncing(entry.id)
    await outbox.reject(entry.id, 'Not valid')
    const fixture = TestBed.createComponent(ShellHeaderComponent)
    fixture.componentRef.setInput('title', 'Sample trip')
    fixture.componentRef.setInput('backLink', '/trips')
    const host = fixture.nativeElement as HTMLElement
    host.setAttribute('data-spec-host', '')
    document.body.append(host)
    const button = await vi.waitFor(() => {
      fixture.detectChanges()
      const found = host.querySelector<HTMLButtonElement>(
        '[data-testid="shell.connection.resolve"]'
      )
      expect(found).not.toBeNull()
      return found!
    })
    button.focus()
    button.click()
    const sheet = await vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('app-pending-sheet')
      expect(found).not.toBeNull()
      return found!
    })
    return { fixture, host, button, sheet, entry }
  }

  it('"needs attention" opens the Pending sheet, and closing it gives the focus back', async () => {
    const { button } = await withRefusedChange()
    expect(TestBed.inject(Dialog).openDialogs).toHaveLength(1)

    TestBed.inject(Dialog).closeAll()

    await vi.waitFor(() => expect(document.activeElement).toBe(button))
  })

  it('a second tap while the sheet loads opens only one', async () => {
    const { button } = await withRefusedChange()
    TestBed.inject(Dialog).closeAll()

    button.click()
    button.click()

    await vi.waitFor(() => expect(TestBed.inject(Dialog).openDialogs).toHaveLength(1))
  })

  it('with the last change settled the focus lands on the header, not nowhere', async () => {
    const { fixture, host, entry } = await withRefusedChange()

    await outbox.discard(entry.id)

    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(document.querySelector('app-pending-sheet')).toBeNull()
      expect(document.activeElement).toBe(host.querySelector('[data-testid="shell.back"]'))
    })
  })
})
