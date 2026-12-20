import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import User from '#models/user'
import { soleOwnedSharedTrips, soloTrips } from '#domain/account_deletion'
import { isAccountDue } from '#domain/data_retention'
import { purgeFailure } from '#services/purge/purge_failure'
import type { PurgeRun } from '#services/purge/purge_run'
import { TripPurge } from '#services/purge/trip_purge'
import { TripMembership } from '#services/trip_membership'

export interface AccountPurgeResult {
  accounts: number
  /** Trips only the purged accounts used. */
  soloTrips: number
  /** Due accounts left alone because they own a trip other people use. */
  blocked: number
  failed: number
}

type Step = 'trip purged' | 'account purged' | 'kept' | 'blocked' | 'failed'

/**
 * Deletes accounts past their grace period, one small transaction at a
 * time: first each trip nobody else uses, the account last. Every step
 * locks the account and asks all the questions again, so a deletion
 * cancelled half-way stops there. Trips with other members are never
 * touched; an account that is the only owner of one is left as it is.
 */
@inject()
export class AccountPurge {
  constructor(
    private readonly memberships: TripMembership,
    private readonly trips: TripPurge,
    private readonly logger: Logger
  ) {}

  /** What `purge` would do to every account due at `now`, without doing it. */
  async count(now: Date): Promise<Omit<AccountPurgeResult, 'failed'>> {
    const result = { accounts: 0, soloTrips: 0, blocked: 0 }
    // The trip rule runs first: its trips no longer count here.
    const dueTrips = new Set(await this.trips.dueIds(now))
    for (const id of await this.dueIds(now)) {
      const memberships = await this.memberships.ownershipOf(id)
      const owned = memberships.filter((membership) => !dueTrips.has(membership.tripId))
      if (soleOwnedSharedTrips(owned).length > 0) {
        result.blocked += 1
        continue
      }
      result.accounts += 1
      result.soloTrips += soloTrips(owned).length
    }
    return result
  }

  async purge(run: PurgeRun): Promise<AccountPurgeResult> {
    const result: AccountPurgeResult = { accounts: 0, soloTrips: 0, blocked: 0, failed: 0 }
    for (const id of await this.dueIds(run.now, run.limits.itemsPerRun)) {
      let step: Step = 'trip purged'
      while (step === 'trip purged' && !run.outOfTime) {
        step = await this.tryStep(id, run.now)
        if (step === 'trip purged') result.soloTrips += 1
        if (step === 'account purged') result.accounts += 1
        if (step === 'blocked') result.blocked += 1
        if (step === 'failed') result.failed += 1
      }
    }
    return result
  }

  private async dueIds(now: Date, limit?: number): Promise<string[]> {
    const query = db
      .from('users')
      .where('deletion_scheduled_at', '<=', now)
      .orderBy('deletion_scheduled_at')
      .orderBy('id')
      .select('id')
    if (limit !== undefined) query.limit(limit)
    return ((await query) as { id: string }[]).map((row) => row.id)
  }

  private async tryStep(userId: string, now: Date): Promise<Step> {
    try {
      return await db.transaction((trx) => this.step(trx, userId, now))
    } catch (error) {
      this.logger.error({ failure: purgeFailure(error) }, 'an account could not be purged')
      return 'failed'
    }
  }

  /** Deletes one solo trip of the account or, when none is left, the account. */
  private async step(trx: TransactionClientContract, userId: string, now: Date): Promise<Step> {
    const user = await User.query({ client: trx }).where('id', userId).forUpdate().first()
    if (!user) return 'kept'
    const deletionScheduledAt = user.deletionScheduledAt?.toJSDate() ?? null
    if (!isAccountDue({ deletionScheduledAt }, now)) return 'kept'

    const owned = await this.memberships.ownershipOf(userId, trx)
    if (soleOwnedSharedTrips(owned).length > 0) return 'blocked'
    const [tripId] = soloTrips(owned)
    if (tripId) return this.purgeSoloTrip(trx, userId, tripId, now)

    // Locked, a membership cannot turn into an ownership between this check and the delete.
    await trx.from('trip_members').where('user_id', userId).orderBy('id').forUpdate().select('id')
    const left = await this.memberships.ownershipOf(userId, trx)
    if (left.some((membership) => membership.role === 'owner')) return 'kept'
    await trx.from('users').where('id', userId).delete()
    return 'account purged'
  }

  private async purgeSoloTrip(
    trx: TransactionClientContract,
    userId: string,
    tripId: string,
    now: Date
  ): Promise<Step> {
    // With the trip locked nobody can join it: ask once more whether it is still a solo trip.
    await trx.from('trips').where('id', tripId).forUpdate().select('id')
    const owned = await this.memberships.ownershipOf(userId, trx)
    if (!soloTrips(owned).includes(tripId)) return 'kept'
    return (await this.trips.purgeLocked(trx, tripId, now)) ? 'trip purged' : 'failed'
  }
}
