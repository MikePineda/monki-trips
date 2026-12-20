import { inject } from '@adonisjs/core'
import db from '@adonisjs/lucid/services/db'
import { groupDueAccounts, type AccountGroup } from '#domain/account_groups'
import { TripMembership } from '#services/trip_membership'

/**
 * What is due as a whole at one moment, without its rows: the report counts
 * from it and the purge works through it, so both mean the same data.
 */
export interface PurgePlan {
  /** Trips past their restore window, and trips an earlier run claimed and did not finish. */
  tripIds: string[]
  /** Due accounts that can go, with the trips that go with them. */
  groups: AccountGroup[]
  /** Due accounts that own a trip somebody who stays still uses. */
  blocked: string[]
  /**
   * Everything that goes as a whole. Rows inside are not due on their own:
   * they cascade, so no other step counts or deletes them.
   */
  whole: { tripIds: string[]; accountIds: string[] }
}

/**
 * Makes the plan. Nothing is locked: whoever deletes asks again. What has
 * no files comes first, so a storage that hangs never holds it back; then
 * the longest overdue.
 */
@inject()
export class PurgePlanner {
  constructor(private readonly memberships: TripMembership) {}

  async plan(now: Date): Promise<PurgePlan> {
    const tripIds = await this.dueTrips(now)
    const accountIds = await this.dueAccounts(now)
    // The trip rule runs first: an account no longer owns the trips it takes.
    const ended = new Set(tripIds)
    const allOwned = await this.memberships.ownedTripsOf(accountIds)
    const owned = allOwned.filter(({ tripId }) => !ended.has(tripId))
    const { groups, blocked } = groupDueAccounts(
      accountIds.map((id) => ({ id, owned: owned.filter(({ userId }) => userId === id) }))
    )
    const heavy = await this.tripsWithFiles(groups.flatMap((group) => group.soloTrips))
    const hasFiles = (group: AccountGroup) => group.soloTrips.some((id) => heavy.has(id))
    return {
      tripIds,
      groups: [
        ...groups.filter((group) => !hasFiles(group)),
        ...groups.filter((group) => hasFiles(group)),
      ],
      blocked,
      whole: {
        tripIds: [...tripIds, ...groups.flatMap((group) => group.soloTrips)],
        accountIds: groups.flatMap((group) => group.accounts),
      },
    }
  }

  private async dueTrips(now: Date): Promise<string[]> {
    const { rows } = await db.rawQuery<{ rows: { id: string }[] }>(
      `select t.id from trips t
       where t.purge_started_at is not null
          or (t.deleted_at is not null and t.purge_after <= ?)
       order by exists (select 1 from documents d
                        where d.trip_id = t.id and d.storage_key is not null),
                t.purge_after nulls first, t.id`,
      [now]
    )
    return rows.map((row) => row.id)
  }

  private async dueAccounts(now: Date): Promise<string[]> {
    const { rows } = await db.rawQuery<{ rows: { id: string }[] }>(
      `select u.id from users u
       where u.purge_started_at is not null or u.deletion_scheduled_at <= ?
       order by u.deletion_scheduled_at nulls first, u.id`,
      [now]
    )
    return rows.map((row) => row.id)
  }

  private async tripsWithFiles(tripIds: string[]): Promise<Set<string>> {
    const rows = (await db
      .from('documents')
      .whereIn('trip_id', tripIds)
      .whereNotNull('storage_key')
      .distinct('trip_id')) as { trip_id: string }[]
    return new Set(rows.map((row) => row.trip_id))
  }
}
