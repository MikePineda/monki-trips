import { ChangeDetectionStrategy, Component, input, output } from '@angular/core'
import { TranslocoPipe } from '@jsverse/transloco'
import type { ConnectionStatus } from '../../../domain/connection-status'
import { countKey } from '../../../domain/count-key'
import { MkIconComponent } from '../icon/icon.component'
import { provideUiI18n } from '../ui-i18n'
import { MkConnectionStatusComponent } from './connection-status.component'

/**
 * The connection status as the header carries it: the line itself, and
 * while changes need attention a button over it that asks for the list of
 * them (`resolve`). The button lies beside the live region, never inside,
 * so the region announces text only; it takes a 44 px target around the
 * line without making the header taller.
 */
@Component({
  selector: 'mk-connection-indicator',
  imports: [TranslocoPipe, MkIconComponent, MkConnectionStatusComponent],
  viewProviders: [provideUiI18n()],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'mk-connection-indicator' },
  styles: `
    :host {
      position: relative;
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      vertical-align: top;
    }
    .mk-connection-indicator__chevron {
      color: var(--ink-3);
    }
    .mk-connection-indicator__button {
      position: absolute;
      inset: 50% 0 auto;
      height: var(--tap-target);
      padding: 0;
      border: 0;
      border-radius: var(--radius-md);
      background: transparent;
      cursor: pointer;
      transform: translateY(-50%);
    }
  `,
  template: `
    <mk-connection-status [status]="status()" />
    @if (status().state === 'failed') {
      <mk-icon class="mk-connection-indicator__chevron" name="chevron-right" [size]="16" />
      <button
        class="mk-connection-indicator__button"
        type="button"
        aria-haspopup="dialog"
        [attr.aria-label]="
          'ui.connection.' + countKey('resolve', status().count)
            | transloco: { count: status().count }
        "
        data-testid="shell.connection.resolve"
        (click)="resolve.emit()"
      ></button>
    }
  `,
})
export class MkConnectionIndicatorComponent {
  readonly status = input.required<ConnectionStatus>()
  /** The person asked to see the changes that need attention. */
  readonly resolve = output<void>()

  protected readonly countKey = countKey
}
