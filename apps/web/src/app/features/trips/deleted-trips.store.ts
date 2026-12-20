import { Injectable, inject, signal } from '@angular/core'
import type { DeletedTrip } from '@monkitrips/shared'
import { ApiFailure } from '../../core/api/api-failure'
import { DELETED_TRIPS_API } from '../../core/api/deleted-trips-api'
import { SessionStore } from '../../core/session/session.store'
import { TripsStore } from './trips.store'

/**
 * The trips the person deleted and can still restore, read from the server
 * each time the section opens and never kept on the device. The section
 * provides it, so the list goes away with it. A list that cannot be read
 * leaves the section hidden: the trip list above says what is wrong.
 */
@Injectable()
export class DeletedTripsStore {
  private readonly api = inject(DELETED_TRIPS_API)
  private readonly session = inject(SessionStore)
  private readonly liveTrips = inject(TripsStore)

  readonly trips = signal<DeletedTrip[]>([])
  /** Id of the trip being restored, null when none is. */
  readonly restoring = signal<string | null>(null)
  /** Why the last restore did not happen. */
  readonly failure = signal<ApiFailure | null>(null)

  async load(): Promise<void> {
    try {
      this.trips.set(await this.api.list())
    } catch (error) {
      this.trips.set([])
      await this.session.handleUnauthorized(error)
    }
  }

  /**
   * Restores the trip and brings it back to the list with its content.
   * Answers whether it was restored; `failure` says why not.
   */
  async restore(trip: DeletedTrip): Promise<boolean> {
    this.failure.set(null)
    this.restoring.set(trip.id)
    try {
      await this.api.restore(trip.id)
    } catch (error) {
      const failure = toFailure(error)
      if (!(await this.session.handleUnauthorized(failure))) {
        this.failure.set(failure)
      }
      return false
    } finally {
      this.restoring.set(null)
    }
    this.trips.update((trips) => trips.filter((candidate) => candidate.id !== trip.id))
    await this.liveTrips.refresh()
    return true
  }
}

function toFailure(error: unknown): ApiFailure {
  return error instanceof ApiFailure
    ? error
    : new ApiFailure({ kind: 'network', message: String(error) })
}
