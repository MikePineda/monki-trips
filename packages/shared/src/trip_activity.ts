/**
 * The activity feed of a trip on the wire (`GET /trips/:tripId/activity`):
 * who changed what and when. Field names only, never values, so a booking
 * code or an emergency contact never travels here.
 */
import type { IsoInstant } from './domain/zoned_instant.ts'

/** What a change did to its row. */
export const ACTIVITY_ACTIONS = ['created', 'updated', 'deleted'] as const
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number]

/** How the change was made: by the member, or by a proposal of the assistant they accepted. */
export const ACTIVITY_VIAS = ['app', 'assistant'] as const
export type ActivityVia = (typeof ACTIVITY_VIAS)[number]

export interface TripActivityEntry {
  /** The server's identity, as a string (a Postgres bigint). */
  id: string
  tripId: string
  actorUserId: string | null
  /** Display name of the actor, or null for an account that is gone. */
  actorName: string | null
  /** The sync entity of the row; a client shows one it does not know in general terms. */
  entity: string
  entityId: string
  action: ActivityAction
  /** Names of the fields that changed, in the entity's wire shape. */
  fields: string[]
  via: ActivityVia
  createdAt: IsoInstant
}

/** `metadata` of a page of the feed: the opaque cursor of the next page, null on the last one. */
export interface TripActivityMetadata {
  nextCursor: string | null
}
