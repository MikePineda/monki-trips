import type { ActivityAction, ActivityVia, TripActivityEntry } from '@monkitrips/shared'

/** A `trip_activity` row joined with the display name of its actor. */
export interface TripActivityDbRow {
  id: string | number
  trip_id: string
  actor_user_id: string | null
  actor_name: string | null
  entity: string
  entity_id: string
  action: ActivityAction
  fields: string[]
  via: ActivityVia
  created_at: Date
}

export function toTripActivityWire(row: TripActivityDbRow): TripActivityEntry {
  return {
    id: String(row.id),
    tripId: row.trip_id,
    actorUserId: row.actor_user_id,
    actorName: row.actor_name,
    entity: row.entity,
    entityId: row.entity_id,
    action: row.action,
    fields: row.fields,
    via: row.via,
    createdAt: row.created_at.toISOString(),
  }
}
