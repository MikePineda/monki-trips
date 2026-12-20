import { TestBed } from '@angular/core/testing'
import { TranslocoService } from '@jsverse/transloco'
import { i18nTesting } from '../../../../testing/i18n-testing'
import type { ConnectionStatus } from '../../../domain/connection-status'
import { MkConnectionIndicatorComponent } from './connection-indicator.component'

describe('mk-connection-indicator', () => {
  function render(status: ConnectionStatus, lang = 'en') {
    TestBed.configureTestingModule({ imports: [MkConnectionIndicatorComponent, i18nTesting()] })
    TestBed.inject(TranslocoService).setActiveLang(lang)
    const fixture = TestBed.createComponent(MkConnectionIndicatorComponent)
    const resolve = vi.fn()
    fixture.componentInstance.resolve.subscribe(resolve)
    fixture.componentRef.setInput('status', status)
    fixture.detectChanges()
    const host = fixture.nativeElement as HTMLElement
    return { fixture, host, resolve, button: host.querySelector('button') }
  }

  it('changes that need attention are a button that asks for the list of them', () => {
    const { button, resolve } = render({ state: 'failed', count: 2 })

    button!.click()

    expect(resolve).toHaveBeenCalledOnce()
    expect(button!.getAttribute('aria-haspopup')).toBe('dialog')
  })

  it.each([
    [1, 'en', '1 change needs attention. Review'],
    [2, 'en', '2 changes need attention. Review'],
    [1, 'es', '1 cambio necesita atención. Revisar'],
  ])('%i in %s: its name starts with what the line says', (count, lang, label) => {
    const { host, button } = render({ state: 'failed', count }, lang)

    expect(button!.getAttribute('aria-label')).toBe(label)
    expect(label).toContain(host.querySelector('[role="status"]')!.textContent!.trim())
  })

  it('the button lies beside the live region, never inside it', () => {
    const { host } = render({ state: 'failed', count: 1 })

    expect(host.querySelector('[role="status"]')).not.toBeNull()
    expect(host.querySelector('[role="status"] button')).toBeNull()
  })

  it.each<ConnectionStatus>([
    { state: 'synced', count: 0 },
    { state: 'offline', count: 2 },
    { state: 'syncing', count: 1 },
    { state: 'pending', count: 1 },
    { state: 'stale', count: 2 },
  ])('$state asks for nothing: no button', (status) => {
    expect(render(status).button).toBeNull()
  })
})
