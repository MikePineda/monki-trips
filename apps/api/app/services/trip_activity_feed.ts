import db from '@adonisjs/lucid/services/db'
import type { TripActivityEntry } from '@monkitrips/shared'
import { decodeActivityCursor, encodeActivityCursor } from '#domain/activity_cursor'
import { toTripActivityWire, type TripActivityDbRow } from '#transformers/trip_activity_wire'

/** Lines of one page of the feed. */
export const ACTIVITY_PAGE_SIZE = 50

/**
 * Reads the activity of one trip, newest first. Keyset pagination on the
 * `(trip_id, id)` index: a page resumes below the last id served, so lines
 * written meanwhile neither shift nor repeat what comes next.
 */
export class TripActivityFeed {
  async page(
    tripId: string,
    cursor?: string
  ): Promise<{ entries: TripActivityEntry[]; nextCursor: string | null }> {
    const before = cursor === undefined ? null : decodeActivityCursor(cursor)
    const query = db
      .from('trip_activity')
      .leftJoin('users', 'users.id', 'trip_activity.actor_user_id')
      .where('trip_activity.trip_id', tripId)
      .orderBy('trip_activity.id', 'desc')
      // One more than the page tells whether there is another.
      .limit(ACTIVITY_PAGE_SIZE + 1)
      .select('trip_activity.*', 'users.display_name as actor_name')
    if (before !== null) query.where('trip_activity.id', '<', before)

    const rows = (await query) as TripActivityDbRow[]
    const entries = rows.slice(0, ACTIVITY_PAGE_SIZE).map(toTripActivityWire)
    const last = entries.at(-1)
    return {
      entries,
      nextCursor: rows.length > ACTIVITY_PAGE_SIZE && last ? encodeActivityCursor(last.id) : null,
    }
  }
}
