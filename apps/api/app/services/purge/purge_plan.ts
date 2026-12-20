import { inject } from '@adonisjs/core'
import db from '@adonisjs/lucid/services/db'
import { groupDueAccounts, type AccountGroup } from '#domain/account_groups'
import { TripMembership } from '#services/trip_membership'

/** Part of a plan: its trips go first, then its accounts. */
export interface PurgePass {
  /** Trips past their restore window, and trips an earlier run claimed and did not finish. */
  tripIds: string[]
  /** Due accounts that can go, with the trips that go with them. */
  groups: AccountGroup[]
}

/**
 * What is due as a whole at one moment, without its rows: the report counts
 * from it and the purge works through it, so both mean the same data.
 */
export interface PurgePlan {
  /** What goes without asking the storage for anything. */
  light: PurgePass
  /** What has files: a storage that hangs holds back only this. */
  heavy: PurgePass
  /** Due accounts that own a trip somebody who stays still uses. */
  blocked: string[]
  /**
   * Everything that goes as a whole. Rows inside are not due on their own:
   * they cascade, so no other step counts or deletes them.
   */
  whole: { tripIds: string[]; accountIds: string[] }
}

/**
 * Makes the plan. Nothing is locked: whoever deletes asks again. In each
 * pass the longest overdue come first.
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
    const withFiles = await this.tripsWithFiles([
      ...tripIds,
      ...groups.flatMap((group) => group.soloTrips),
    ])
    const heavyOwners = await this.ownersOf([...withFiles], accountIds)
    const isHeavy = (group: AccountGroup) => group.accounts.some((id) => heavyOwners.has(id))
    return {
      light: {
        tripIds: tripIds.filter((id) => !withFiles.has(id)),
        groups: groups.filter((group) => !isHeavy(group)),
      },
      heavy: {
        tripIds: tripIds.filter((id) => withFiles.has(id)),
        groups: groups.filter((group) => isHeavy(group)),
      },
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
       order by t.purge_after nulls first, t.id`,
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

  /**
   * Which of the accounts own one of the trips, through a tombstoned
   * membership too: the account goes after its trips, so one whose trip an
   * earlier run claimed waits for that trip's files.
   */
  private async ownersOf(tripIds: string[], accountIds: string[]): Promise<Set<string>> {
    const rows = (await db
      .from('trip_members')
      .whereIn('trip_id', tripIds)
      .whereIn('user_id', accountIds)
      .where('role', 'owner')
      .distinct('user_id')) as { user_id: string }[]
    return new Set(rows.map((row) => row.user_id))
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
