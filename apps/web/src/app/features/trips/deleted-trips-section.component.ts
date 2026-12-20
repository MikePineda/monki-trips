import { ChangeDetectionStrategy, Component, inject } from '@angular/core'
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco'
import type { DeletedTrip } from '@monkitrips/shared'
import { intlLocale } from '../../core/i18n/intl-locale'
import { TIME_ZONE } from '../../core/offline/time-zone'
import { formatDateRange } from '../../domain/date-range'
import { formatDayDate } from '../../domain/day-date'
import { localToday } from '../../domain/local-today'
import { TRIP_ERROR_CODES } from '../../layouts/shell/shell-i18n'
import { MkApiErrorComponent } from '../../shared/ui/api-error/api-error.component'
import { MkButtonComponent } from '../../shared/ui/button/button.component'
import { MkSectionComponent } from '../../shared/ui/layout/section.component'
import { MkStackComponent } from '../../shared/ui/layout/stack.component'
import { MkListRowComponent } from '../../shared/ui/list/list-row.component'
import { MkListComponent } from '../../shared/ui/list/list.component'
import { MkTextComponent } from '../../shared/ui/text/text.component'
import { ToastService } from '../../shared/ui/toast/toast.service'
import { DeletedTripsStore } from './deleted-trips.store'

/**
 * "Recently deleted", below the trip list: the trips the person deleted,
 * the day each one is deleted for good, and the button that brings it back.
 * Nothing shows without any. The page renders it only while signed in and
 * online, and loads it apart from the list.
 */
@Component({
  selector: 'app-deleted-trips-section',
  imports: [
    TranslocoPipe,
    MkApiErrorComponent,
    MkButtonComponent,
    MkListComponent,
    MkListRowComponent,
    MkSectionComponent,
    MkStackComponent,
    MkTextComponent,
  ],
  providers: [DeletedTripsStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (store.trips().length > 0) {
      <mk-section [eyebrow]="'history.deleted.title' | transloco" data-testid="trips.deleted">
        <mk-stack gap="1">
          <mk-api-error
            [failure]="store.failure()"
            scope="shell"
            [knownCodes]="codes"
            testId="trips.deleted.error"
          />
          <mk-list>
            @for (trip of store.trips(); track trip.id) {
              <mk-list-row [title]="trip.name" [meta]="dates(trip)" testId="trips.deleted.item">
                <span mkRowExtra mk-text variant="caption" tone="ink-2">
                  {{ 'history.deleted.purgedOn' | transloco: { date: purgedOn(trip) } }}
                </span>
                <button
                  mkRowTrailing
                  mk-button
                  variant="secondary"
                  size="sm"
                  type="button"
                  [loading]="store.restoring() === trip.id"
                  [attr.aria-label]="'history.deleted.restoreTrip' | transloco: { trip: trip.name }"
                  data-testid="trips.deleted.restore"
                  (click)="restore(trip)"
                >
                  {{ 'history.deleted.restore' | transloco }}
                </button>
              </mk-list-row>
            }
          </mk-list>
        </mk-stack>
      </mk-section>
    }
  `,
})
export class DeletedTripsSectionComponent {
  protected readonly store = inject(DeletedTripsStore)
  private readonly toasts = inject(ToastService)
  private readonly transloco = inject(TranslocoService)
  private readonly zone = inject(TIME_ZONE)
  private readonly locale = intlLocale()

  protected readonly codes = TRIP_ERROR_CODES

  constructor() {
    void this.store.load()
  }

  protected dates(trip: DeletedTrip): string {
    return formatDateRange(trip.startsOn, trip.endsOn, this.locale())
  }

  /** The deadline as a day on this device: "1 Dec 2026". */
  protected purgedOn(trip: DeletedTrip): string {
    return formatDayDate(localToday(trip.purgeAfter, this.zone), this.locale(), false, true)
  }

  protected async restore(trip: DeletedTrip): Promise<void> {
    if (await this.store.restore(trip)) {
      this.toasts.show({
        message: this.transloco.translate('history.deleted.restored', { trip: trip.name }),
      })
    }
  }
}
