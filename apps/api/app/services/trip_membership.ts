import db from '@adonisjs/lucid/services/db'
import type { QueryClientContract, TransactionClientContract } from '@adonisjs/lucid/types/database'
import type { TripMemberRole } from '@monkitrips/shared'
import Trip from '#models/trip'
import TripMember from '#models/trip_member'
import type User from '#models/user'
import type { OwnedMembership } from '#domain/account_deletion'

/**
 * Queries over who belongs to which trip. Everything tenant-scoped starts
 * here: a trip the person is not a live member of simply does not exist for
 * them (404, never 403).
 */
export class TripMembership {
  /** The person's live membership in a trip, with the trip loaded, or null. */
  async find(user: User, tripId: string): Promise<TripMember | null> {
    return TripMember.query()
      .where('trip_id', tripId)
      .where('user_id', user.id)
      .whereNull('deleted_at')
      .preload('trip')
      .first()
  }

  /**
   * Live memberships of a trip, picked by membership id or by user id, read
   * and locked `FOR UPDATE` inside `trx`. Role checks that guard a write run
   * on these rows, not on ones loaded before the transaction: a member who
   * left or changed role meanwhile is seen as they are now. Rows lock in id
   * order so two transactions locking the same pair never deadlock.
   */
  async lockLive(
    trx: TransactionClientContract,
    tripId: string,
    pick: { ids?: string[]; userIds?: string[] }
  ): Promise<TripMember[]> {
    return TripMember.query({ client: trx })
      .where('trip_id', tripId)
      .whereNull('deleted_at')
      .where((query) => {
        query.whereIn('id', pick.ids ?? []).orWhereIn('user_id', pick.userIds ?? [])
      })
      .orderBy('id')
      .forUpdate()
  }

  /** Live members of a trip with their accounts, owner first then by join date. */
  async membersOf(tripId: string): Promise<TripMember[]> {
    return TripMember.query()
      .where('trip_id', tripId)
      .whereNull('deleted_at')
      .preload('user')
      .orderByRaw("case when role = 'owner' then 0 else 1 end")
      .orderBy('joined_at', 'asc')
  }

  /** The person's live memberships in live (not soft-deleted) trips, with the trip loaded, newest first. */
  async tripsOf(user: User): Promise<TripMember[]> {
    return TripMember.query()
      .where('user_id', user.id)
      .whereNull('deleted_at')
      .whereHas('trip', (trip) => trip.whereNull('deleted_at'))
      .preload('trip')
      .orderBy('joined_at', 'desc')
  }

  /** Live member counts per trip id. */
  async memberCounts(tripIds: string[]): Promise<Map<string, number>> {
    if (tripIds.length === 0) return new Map()
    const rows = await TripMember.query()
      .whereIn('trip_id', tripIds)
      .whereNull('deleted_at')
      .groupBy('trip_id')
      .select('trip_id')
      .count('* as count')
    return new Map(
      rows.map((row) => {
        const { count } = row.$extras as { count: string | number }
        return [row.tripId, Number(count)]
      })
    )
  }

  /**
   * The account's live memberships, in live and deleted trips alike, each
   * with how many other people are live members.
   */
  async ownershipOf(userId: string): Promise<OwnedMembership[]> {
    const rows = await this.liveMemberships([userId], db.connection())
    return rows.map((row) => ({
      tripId: row.trip_id,
      role: row.role,
      otherMemberCount: row.others.length,
    }))
  }

  /** The trips each of these accounts owns, live and deleted alike, with their other live members. */
  async ownedTripsOf(
    userIds: string[],
    client: QueryClientContract | TransactionClientContract = db.connection()
  ): Promise<{ userId: string; tripId: string; otherMemberIds: string[] }[]> {
    const rows = await this.liveMemberships(userIds, client)
    return rows
      .filter((row) => row.role === 'owner')
      .map((row) => ({ userId: row.user_id, tripId: row.trip_id, otherMemberIds: row.others }))
  }

  /**
   * The one definition of "other member" the account deletion rules use: a
   * soft-deleted membership is not a member.
   */
  private async liveMemberships(
    userIds: string[],
    client: QueryClientContract | TransactionClientContract
  ): Promise<{ user_id: string; trip_id: string; role: TripMemberRole; others: string[] }[]> {
    const { rows } = await client.rawQuery<{
      rows: { user_id: string; trip_id: string; role: TripMemberRole; others: string[] }[]
    }>(
      `select mine.user_id, mine.trip_id, mine.role,
              array(select other.user_id::text from trip_members other
                    where other.trip_id = mine.trip_id
                      and other.user_id <> mine.user_id
                      and other.deleted_at is null) as others
       from trip_members mine
       where mine.user_id = any(?::uuid[]) and mine.deleted_at is null
       order by mine.joined_at desc, mine.trip_id`,
      [userIds]
    )
    return rows
  }

  /** Deleted trips the person owns and can still restore at `now`, newest deletion first. */
  async restorableTripsOf(user: User, now: Date): Promise<Trip[]> {
    return Trip.query()
      .whereNotNull('deleted_at')
      .where('purge_after', '>', now)
      .whereNull('purge_started_at')
      .whereHas('members', (members) =>
        members.where('user_id', user.id).where('role', 'owner').whereNull('deleted_at')
      )
      .orderBy('deleted_at', 'desc')
      .orderBy('id')
  }
}
