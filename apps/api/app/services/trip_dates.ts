import type Trip from '#models/trip'
import type { TripDates } from '#domain/data_retention'

/** The instants the retention rules read, as plain dates. */
export function tripDates(trip: Trip): TripDates {
  return {
    deletedAt: trip.deletedAt?.toJSDate() ?? null,
    purgeAfter: trip.purgeAfter?.toJSDate() ?? null,
    purgeStartedAt: trip.purgeStartedAt?.toJSDate() ?? null,
  }
}
