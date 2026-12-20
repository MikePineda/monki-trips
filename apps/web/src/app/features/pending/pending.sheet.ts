import { DialogRef } from '@angular/cdk/dialog'
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core'
import { RouterLink } from '@angular/router'
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco'
import { LangStore } from '../../core/i18n/lang.store'
import { FailedChangesService } from '../../core/offline/failed-changes.service'
import { liveSignal } from '../../core/offline/live'
import { OnlineStore } from '../../core/offline/online.store'
import { formatLocaleFor } from '../../domain/locale'
import { formatMoney } from '../../domain/money'
import { MkButtonComponent } from '../../shared/ui/button/button.component'
import { MkRowComponent } from '../../shared/ui/layout/row.component'
import { MkSectionComponent } from '../../shared/ui/layout/section.component'
import { MkStackComponent } from '../../shared/ui/layout/stack.component'
import { MkSheetComponent } from '../../shared/ui/sheet/sheet.component'
import { SheetService } from '../../shared/ui/sheet/sheet.service'
import { MkTextComponent } from '../../shared/ui/text/text.component'
import { failedChangeItems, type FailedChangeItem } from './failed-change-items'
import { providePendingI18n } from './pending-i18n'

/**
 * The changes the server refused, oldest first: what each one is, the
 * server's message and what the person can do about it. Open goes to the
 * row's screen, Retry sends the row as it is now, Discard (confirmed, and
 * only with a connection) brings back the server's version. The sheet
 * closes itself once nothing is left to decide.
 */
@Component({
  selector: 'app-pending-sheet',
  imports: [
    RouterLink,
    TranslocoPipe,
    MkSheetComponent,
    MkButtonComponent,
    MkRowComponent,
    MkSectionComponent,
    MkStackComponent,
    MkTextComponent,
  ],
  providers: [providePendingI18n()],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <mk-sheet [title]="'pending.title' | transloco">
      <mk-stack gap="2">
        <p mk-text tone="ink-2" tabindex="-1" #intro data-testid="pending.intro">
          {{ 'pending.intro' | transloco }}
        </p>
        @if (!online()) {
          <p
            mk-text
            variant="caption"
            tone="ink-2"
            id="pending-offline"
            data-testid="pending.offline"
          >
            {{ 'pending.offline' | transloco }}
          </p>
        }
        @if (discardFailed()) {
          <p
            mk-text
            variant="caption"
            tone="status-critical"
            role="alert"
            data-testid="pending.discardFailed"
          >
            {{ 'pending.discardFailed' | transloco }}
          </p>
        }
        <div role="list" data-testid="pending.list">
          @for (item of items(); track item.id) {
            <mk-section role="listitem" data-testid="pending.item">
              <mk-stack gap="1">
                <mk-stack gap="half">
                  <p
                    mk-text
                    variant="body-strong"
                    [breakAnywhere]="true"
                    data-testid="pending.item.name"
                  >
                    {{ name(item) }}
                  </p>
                  <p
                    mk-text
                    variant="caption"
                    tone="ink-3"
                    [breakAnywhere]="true"
                    data-testid="pending.item.what"
                  >
                    {{ what(item) }}
                  </p>
                  <p mk-text [breakAnywhere]="true" data-testid="pending.item.message">
                    {{ item.message || ('pending.noMessage' | transloco) }}
                  </p>
                </mk-stack>
                <mk-row gap="1" [wrap]="true">
                  @if (item.link; as link) {
                    <a
                      mk-button
                      variant="secondary"
                      size="sm"
                      [routerLink]="link"
                      [attr.aria-label]="'pending.openLabel' | transloco: { name: name(item) }"
                      data-testid="pending.open"
                      (click)="ref.close()"
                    >
                      {{ 'pending.open' | transloco }}
                    </a>
                  }
                  <button
                    mk-button
                    variant="secondary"
                    size="sm"
                    type="button"
                    [disabled]="busy() !== null"
                    [attr.aria-label]="'pending.retryLabel' | transloco: { name: name(item) }"
                    data-testid="pending.retry"
                    (click)="retry(item)"
                  >
                    {{ 'pending.retry' | transloco }}
                  </button>
                  <button
                    mk-button
                    variant="destructive"
                    size="sm"
                    type="button"
                    [loading]="busy() === item.id"
                    [disabled]="!online() || busy() !== null"
                    [attr.aria-label]="'pending.discardLabel' | transloco: { name: name(item) }"
                    [attr.aria-describedby]="online() ? null : 'pending-offline'"
                    data-testid="pending.discard"
                    (click)="discard(item)"
                  >
                    {{ 'pending.discard' | transloco }}
                  </button>
                </mk-row>
              </mk-stack>
            </mk-section>
          }
        </div>
      </mk-stack>
    </mk-sheet>
  `,
})
export class PendingSheet {
  protected readonly ref = inject<DialogRef<void>>(DialogRef)
  private readonly changes = inject(FailedChangesService)
  private readonly sheets = inject(SheetService)
  private readonly transloco = inject(TranslocoService)
  private readonly lang = inject(LangStore).lang
  protected readonly online = inject(OnlineStore).online

  /** Null until the device has answered. */
  protected readonly items = liveSignal<FailedChangeItem[] | null>(failedChangeItems, null)
  /** The entry being discarded. */
  protected readonly busy = signal<string | null>(null)
  protected readonly discardFailed = signal(false)
  private readonly intro = viewChild.required<string, ElementRef<HTMLElement>>('intro', {
    read: ElementRef,
  })

  constructor() {
    effect(() => {
      if (this.items()?.length === 0) {
        this.ref.close()
      }
    })
  }

  protected name(item: FailedChangeItem): string {
    const name = item.name
    if (!name) {
      return this.entity(item)
    }
    if ('text' in name) {
      return name.text
    }
    if ('categoryKey' in name) {
      return this.transloco.translate(`pending.category.${name.categoryKey}`)
    }
    return formatMoney(name.amountMinor, name.currency, formatLocaleFor(this.lang()))
  }

  /** "Event · Change · Demo loop". */
  protected what(item: FailedChangeItem): string {
    const op = item.op && this.transloco.translate<string>(`pending.op.${item.op}`)
    return [this.entity(item), op, item.tripName].filter(Boolean).join(' · ')
  }

  private entity(item: FailedChangeItem): string {
    return this.transloco.translate(`pending.entity.${item.entity ?? 'other'}`)
  }

  protected async retry(item: FailedChangeItem): Promise<void> {
    this.discardFailed.set(false)
    await this.changes.retry(item.id)
    this.keepFocus()
  }

  protected async discard(item: FailedChangeItem): Promise<void> {
    this.discardFailed.set(false)
    const confirmed = await this.sheets.confirm({
      title: this.transloco.translate('pending.confirm.title'),
      body: this.transloco.translate('pending.confirm.body', { name: this.name(item) }),
      confirmLabel: this.transloco.translate('pending.confirm.action'),
      destructive: true,
    })
    if (!confirmed) {
      return
    }
    this.busy.set(item.id)
    try {
      await this.changes.discard(item.id)
      this.keepFocus()
    } catch {
      this.discardFailed.set(true)
    } finally {
      this.busy.set(null)
    }
  }

  /** The pressed button leaves with its row: the focus stays in the sheet, at its start. */
  private keepFocus(): void {
    this.intro().nativeElement.focus()
  }
}
