import type { DeletedTrip } from '@monkitrips/shared'
import type Trip from '#models/trip'

/** A deleted trip its owner can still restore. Only for trips with both instants set. */
export function toDeletedTripWire(trip: Trip): DeletedTrip {
  return {
    id: trip.id,
    name: trip.name,
    startsOn: trip.startsOn.toISODate()!,
    endsOn: trip.endsOn.toISODate()!,
    deletedAt: trip.deletedAt!.toISO()!,
    purgeAfter: trip.purgeAfter!.toISO()!,
  }
}
