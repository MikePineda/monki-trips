import type { TripMemberRole } from './trip_member_role.ts'

/** A person with an account who belongs to a trip. */
export interface TripMember {
  id: string
  tripId: string
  /** Always set on a live membership; null on the tombstone of somebody whose account is gone. */
  userId: string
  role: TripMemberRole
  /** Display name of the account, denormalised for the members screen. */
  displayName: string
  joinedAt: string
  /** ISO instant while the membership is soft-deleted (sync tombstone), absent on the REST routes. */
  deletedAt?: string | null
  updatedAt?: string
}
