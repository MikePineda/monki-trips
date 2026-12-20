import type { DeletedTrip } from '@monkitrips/shared'
import type { DeletedTripsApi } from '../app/core/api/deleted-trips-api'
import { FakeApi } from './fake-api'

/** A synthetic deleted trip the fake API hands out. */
export function fakeDeletedTrip(overrides: Partial<DeletedTrip> = {}): DeletedTrip {
  return {
    id: 'deleted-1',
    name: 'Old harbour',
    startsOn: '2027-03-03',
    endsOn: '2027-03-09',
    deletedAt: '2026-11-01T12:00:00.000+00:00',
    purgeAfter: '2026-12-01T12:00:00.000+00:00',
    ...overrides,
  }
}

/** In-memory stand-in: a restored trip leaves `trips`. */
export class FakeDeletedTripsApi extends FakeApi implements DeletedTripsApi {
  trips: DeletedTrip[] = []
  /** Runs when a trip is restored, for a spec that puts it back in the live list. */
  onRestore: (tripId: string) => void = () => undefined

  list(): Promise<DeletedTrip[]> {
    return this.run('list', () => this.trips)
  }

  restore(tripId: string): Promise<void> {
    return this.run(`restore:${tripId}`, () => {
      this.trips = this.trips.filter((trip) => trip.id !== tripId)
      this.onRestore(tripId)
    })
  }
}
