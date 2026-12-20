import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import User from '#models/user'
import { groupDueAccounts, type AccountGroup } from '#domain/account_groups'
import { isAccountDue } from '#domain/data_retention'
import { purgeFailure } from '#services/purge/purge_failure'
import type { PurgePlan } from '#services/purge/purge_plan'
import type { PurgeRun } from '#services/purge/purge_run'
import { TripPurge } from '#services/purge/trip_purge'
import { TripMembership } from '#services/trip_membership'

export interface AccountPurgeCounts {
  accounts: number
  /** Trips only the purged accounts used. */
  soloTrips: number
  /** Files of those trips. */
  files: number
  /** Due accounts left alone because they own a trip other people use. */
  blocked: number
}

export interface AccountPurgeResult extends AccountPurgeCounts {
  /** Accounts that stay claimed because a file of theirs could not be deleted. */
  failed: number
  /** Accounts that stay claimed because a trip of theirs waits for the next run. */
  unfinished: number
}

/** The address a claimed account holds until its row goes: `.invalid` never receives mail. */
function releasedAddress(userId: string): string {
  return `${userId}@purged.invalid`
}

/**
 * Deletes accounts past their grace period the way `TripPurge` deletes
 * trips: claim, files, rows.
 *
 * The claim locks the accounts, their trips and their memberships, asks all
 * the questions again and, in one transaction, claims the trips nobody else
 * uses, tombstones every membership (the devices of the others learn that
 * the person left) and makes the account one that does not exist: its
 * sessions end, its links stop working and its address is free again. Then
 * the solo trips go, files before rows, and the account last. Trips with
 * other members are never touched; an account that owns one is left as it
 * is.
 *
 * The previous version of the app runs beside this one during an update and
 * does not know `purge_started_at`. It finds no session, no link and no
 * address for a claimed account, so nobody can cancel the deletion there
 * either.
 */
@inject()
export class AccountPurge {
  constructor(
    private readonly memberships: TripMembership,
    private readonly trips: TripPurge,
    private readonly logger: Logger
  ) {}

  /** What `purge` would do, without doing it. */
  async count({ groups, blocked }: PurgePlan): Promise<AccountPurgeCounts> {
    const solo = await this.trips.count(groups.flatMap((group) => group.soloTrips))
    return {
      accounts: groups.reduce((total, group) => total + group.accounts.length, 0),
      soloTrips: solo.trips,
      files: solo.files,
      blocked: blocked.length,
    }
  }

  /** Blocked accounts are counted and cost nothing: the cap is for the ones that go. */
  async purge({ groups, blocked }: PurgePlan, run: PurgeRun): Promise<AccountPurgeResult> {
    const result: AccountPurgeResult = {
      accounts: 0,
      soloTrips: 0,
      files: 0,
      blocked: blocked.length,
      failed: 0,
      unfinished: 0,
    }
    let started = 0
    for (const group of groups) {
      if (run.outOfTime || started >= run.limits.itemsPerRun) break
      started += group.accounts.length
      try {
        await this.purgeGroup(group, run, result)
      } catch (error) {
        result.failed += group.accounts.length
        this.logger.error({ failure: purgeFailure(error) }, 'an account could not be purged')
      }
    }
    return result
  }

  private async purgeGroup(
    group: AccountGroup,
    run: PurgeRun,
    result: AccountPurgeResult
  ): Promise<void> {
    const soloTrips = await db.transaction((trx) => this.claim(trx, group.accounts, run.now))
    if (!soloTrips) return
    let storageFailed = false
    for (const tripId of soloTrips) {
      const { outcome, files } = await this.trips.finish(tripId, run)
      result.files += files
      if (outcome === 'purged') result.soloTrips += 1
      if (outcome === 'failed') storageFailed = true
    }
    for (const id of group.accounts) {
      if (await db.transaction((trx) => this.deleteRow(trx, id))) result.accounts += 1
      else if (storageFailed) result.failed += 1
      else result.unfinished += 1
    }
  }

  /**
   * Claims the accounts together and answers the trips that go with them,
   * or null (and changes nothing) when one of them is no longer due or owns
   * a trip somebody else uses by now. Claiming again changes nothing.
   */
  private async claim(
    trx: TransactionClientContract,
    accountIds: string[],
    now: Date
  ): Promise<string[] | null> {
    const users = await User.query({ client: trx })
      .whereIn('id', accountIds)
      .orderBy('id')
      .forUpdate()
    const allDue =
      users.length === accountIds.length &&
      users.every((user) =>
        isAccountDue(
          {
            deletionScheduledAt: user.deletionScheduledAt?.toJSDate() ?? null,
            purgeStartedAt: user.purgeStartedAt?.toJSDate() ?? null,
          },
          now
        )
      )
    if (!allDue) return null

    // In this order: a locked account joins no trip, and nobody joins a locked trip.
    const owned = await this.memberships.ownedTripsOf(accountIds, trx)
    const tripIds = owned.map(({ tripId }) => tripId)
    await trx.from('trips').whereIn('id', tripIds).orderBy('id').forUpdate().select('id')
    await trx
      .from('trip_members')
      .whereIn('user_id', accountIds)
      .whereNull('deleted_at')
      .orderBy('id')
      .forUpdate()
      .select('id')
    const fresh = await this.memberships.ownedTripsOf(accountIds, trx)
    const { groups, blocked } = groupDueAccounts(
      accountIds.map((id) => ({ id, owned: fresh.filter(({ userId }) => userId === id) }))
    )
    if (blocked.length > 0) return null

    const soloTrips = groups.flatMap((group) => group.soloTrips)
    await this.trips.claim(trx, soloTrips, now)
    await trx
      .from('trip_members')
      .whereIn('user_id', accountIds)
      .whereNull('deleted_at')
      .update({ deleted_at: now })
    await trx.from('user_tokens').whereIn('user_id', accountIds).delete()
    await trx.from('push_subscriptions').whereIn('user_id', accountIds).delete()
    for (const user of users) {
      if (user.purgeStartedAt) continue
      await trx
        .from('users')
        .where('id', user.id)
        .update({
          purge_started_at: now,
          session_version: user.sessionVersion + 1,
          email: releasedAddress(user.id),
        })
    }
    return soloTrips
  }

  /** The account goes last: false while a trip it owned is still claimed. */
  private async deleteRow(trx: TransactionClientContract, userId: string): Promise<boolean> {
    const waiting = await trx
      .from('trip_members')
      .join('trips', 'trips.id', 'trip_members.trip_id')
      .where('trip_members.user_id', userId)
      .where('trip_members.role', 'owner')
      .whereNotNull('trips.purge_started_at')
      .select('trips.id')
      .first()
    if (waiting) return false
    await trx.from('users').where('id', userId).whereNotNull('purge_started_at').delete()
    return true
  }
}
