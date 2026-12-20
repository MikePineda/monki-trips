import { inject, InjectionToken } from '@angular/core'
import type { DeletedTrip } from '@monkitrips/shared'
import { API } from './api'
import { RealDeletedTripsApi } from './real-deleted-trips-api'

/** The trips the person deleted and can still bring back. Failures are ApiFailures. */
export interface DeletedTripsApi {
  /** Newest deletion first; only trips the person owns, before their deadline. */
  list(): Promise<DeletedTrip[]>
  restore(tripId: string): Promise<void>
}

export const DELETED_TRIPS_API = new InjectionToken<DeletedTripsApi>('DELETED_TRIPS_API', {
  providedIn: 'root',
  factory: () => new RealDeletedTripsApi(inject(API)),
})
