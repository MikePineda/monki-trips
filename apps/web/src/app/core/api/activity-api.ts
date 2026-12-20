import { inject, InjectionToken } from '@angular/core'
import type { TripActivityEntry } from '@monkitrips/shared'
import { API } from './api'
import { RealActivityApi } from './real-activity-api'

/** A page of the feed, newest first; `nextCursor` null on the last page. */
export interface ActivityPage {
  entries: TripActivityEntry[]
  nextCursor: string | null
}

/**
 * The activity feed of a trip, paged by an opaque cursor (`metadata.nextCursor`
 * of the list envelope). Failures are ApiFailures.
 */
export interface ActivityApi {
  page(tripId: string, cursor: string | null): Promise<ActivityPage>
}

export const ACTIVITY_API = new InjectionToken<ActivityApi>('ACTIVITY_API', {
  providedIn: 'root',
  factory: () => new RealActivityApi(inject(API)),
})
