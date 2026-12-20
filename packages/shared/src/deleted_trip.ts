/** A trip its owner deleted and can still restore (`GET /trips/deleted`). */
export interface DeletedTrip {
  id: string
  name: string
  /** `YYYY-MM-DD`. */
  startsOn: string
  /** `YYYY-MM-DD`. */
  endsOn: string
  /** ISO instant of the deletion. */
  deletedAt: string
  /** ISO instant from which the trip is deleted for good. */
  purgeAfter: string
}
