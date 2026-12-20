import { ChangeDetectionStrategy, Component, ElementRef, inject, input } from '@angular/core'
import { TranslocoPipe } from '@jsverse/transloco'
import { ConnectionStatusStore } from '../../core/offline/connection-status.store'
import { UpdateService } from '../../core/pwa/update.service'
import { MkBannerComponent } from '../../shared/ui/banner/banner.component'
import { MkButtonComponent } from '../../shared/ui/button/button.component'
import { MkConnectionIndicatorComponent } from '../../shared/ui/connection-status/connection-indicator.component'
import { SheetService } from '../../shared/ui/sheet/sheet.service'
import { MkTopBarComponent } from '../../shared/ui/top-bar/top-bar.component'

/**
 * The header every frame shares: the top bar with an optional back link,
 * the title, the connection indicator under it and the frame's actions
 * (`[mkTopBarActions]`), and, when the cached build is broken, a critical
 * banner offering a reload. The indicator opens the "Pending" sheet while
 * the server refuses changes. Lives under the `shell` scope of its frame.
 */
@Component({
  selector: 'app-shell-header',
  imports: [
    TranslocoPipe,
    MkTopBarComponent,
    MkBannerComponent,
    MkButtonComponent,
    MkConnectionIndicatorComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (updates.unrecoverable()) {
      <mk-banner
        tone="critical"
        role="alert"
        icon="circle-x"
        [title]="'shell.banner.unrecoverable' | transloco"
        data-testid="shell.unrecoverable"
      >
        <button mkBannerAction mk-button variant="ghost" type="button" (click)="updates.reload()">
          {{ 'shell.banner.reload' | transloco }}
        </button>
      </mk-banner>
    }
    <mk-top-bar
      [title]="title()"
      [backLink]="backLink()"
      [backLabel]="'shell.nav.back' | transloco"
    >
      <mk-connection-indicator
        mkTopBarStatus
        [status]="connection.status()"
        (resolve)="openPending()"
      />
      <ng-content select="[mkTopBarActions]" ngProjectAs="[mkTopBarActions]" />
    </mk-top-bar>
  `,
})
export class ShellHeaderComponent {
  readonly title = input.required<string>()
  readonly backLink = input<string | readonly string[]>()

  protected readonly connection = inject(ConnectionStatusStore)
  protected readonly updates = inject(UpdateService)
  private readonly sheets = inject(SheetService)
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)
  private opening = false

  /** The sheet loads when asked for; a second tap meanwhile opens nothing more. */
  protected async openPending(): Promise<void> {
    if (this.opening) {
      return
    }
    this.opening = true
    try {
      const { PendingSheet } = await import('../../features/pending/pending.sheet')
      this.sheets.open(PendingSheet).closed.subscribe(() => this.keepFocus())
    } finally {
      this.opening = false
    }
  }

  /**
   * The sheet gives the focus back to the indicator. With the last change
   * settled its button is gone: the header's first control takes it.
   */
  private keepFocus(): void {
    setTimeout(() => {
      const { ownerDocument } = this.host.nativeElement
      const active = ownerDocument.activeElement
      if (!active || active === ownerDocument.body) {
        this.host.nativeElement.querySelector<HTMLElement>('a[href], button')?.focus()
      }
    })
  }
}
