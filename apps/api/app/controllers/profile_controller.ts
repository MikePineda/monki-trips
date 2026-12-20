import { DateTime } from 'luxon'
import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import type {
  AccountExport as AccountExportWire,
  ApiEnvelope,
  UserProfile,
} from '@monkitrips/shared'
import User from '#models/user'
import { Clock } from '#services/clock'
import { AccountExport } from '#services/account_export'
import { TripMembership } from '#services/trip_membership'
import { stampSessionVersion } from '#services/session_login'
import { ApiException } from '#exceptions/api_exception'
import { deletionDate, soleOwnedSharedTrips } from '#domain/account_deletion'
import { toUserProfile } from '#transformers/user_profile'
import {
  changePasswordValidator,
  deleteAccountValidator,
  updateProfileValidator,
} from '#validators/account'

/** The signed-in person's own account: profile, password, export, deletion. */
@inject()
export default class ProfileController {
  constructor(
    private readonly clock: Clock,
    private readonly memberships: TripMembership,
    private readonly accountExport: AccountExport
  ) {}

  async update(ctx: HttpContext): Promise<ApiEnvelope<UserProfile>> {
    const user = ctx.auth.use('web').getUserOrFail()
    const body = await ctx.request.validateUsing(updateProfileValidator)
    user.merge(body)
    await user.save()
    return { data: toUserProfile(user) }
  }

  /** Re-asks the current password; other sessions end, this one continues. */
  async changePassword(ctx: HttpContext) {
    const user = ctx.auth.use('web').getUserOrFail()
    const body = await ctx.request.validateUsing(changePasswordValidator)
    if (!(await user.verifyPassword(body.currentPassword))) {
      throw new ApiException('E_INVALID_PASSWORD')
    }
    user.password = body.password
    await user.revokeAllSessions()
    stampSessionVersion(ctx, user)
    return ctx.response.noContent()
  }

  async export(ctx: HttpContext): Promise<ApiEnvelope<AccountExportWire>> {
    const user = ctx.auth.use('web').getUserOrFail()
    ctx.response.header('Content-Disposition', 'attachment; filename="monki-trips-export.json"')
    return { data: await this.accountExport.build(user) }
  }

  /**
   * Schedules the hard delete 30 days out and signs the person out
   * everywhere. Refused (409 with `tripIds`) while they own a trip other
   * people still use: ownership must move first.
   */
  async destroy(ctx: HttpContext) {
    const user = ctx.auth.use('web').getUserOrFail()
    const { password } = await ctx.request.validateUsing(deleteAccountValidator)
    if (!(await user.verifyPassword(password))) throw new ApiException('E_INVALID_PASSWORD')

    const liveTrips = await this.memberships.tripsOf(user)
    const owned = await this.memberships.ownershipOf(user.id)
    const blocking = soleOwnedSharedTrips(owned).filter((tripId) =>
      liveTrips.some((membership) => membership.tripId === tripId)
    )
    if (blocking.length > 0) {
      throw new ApiException('E_SOLE_OWNER_OF_SHARED_TRIPS', { tripIds: blocking })
    }

    user.deletionScheduledAt = DateTime.fromJSDate(deletionDate(this.clock.now()))
    await user.revokeAllSessions()
    await ctx.auth.use('web').logout()
    return ctx.response.noContent()
  }

  /**
   * Cancels a scheduled deletion (the person signed in again during the
   * grace period). The row is locked and read again: once a purge claimed
   * the account its data is going, and there is no account to keep (401).
   */
  async restore(ctx: HttpContext): Promise<ApiEnvelope<UserProfile>> {
    const { id } = ctx.auth.use('web').getUserOrFail()
    const user = await db.transaction(async (trx) => {
      const fresh = await User.query({ client: trx }).where('id', id).forUpdate().first()
      if (!fresh || fresh.purgeStartedAt) throw new ApiException('E_UNAUTHORIZED')
      if (!fresh.deletionScheduledAt) throw new ApiException('E_DELETION_NOT_SCHEDULED')
      fresh.deletionScheduledAt = null
      await fresh.save()
      return fresh
    })
    return { data: toUserProfile(user) }
  }
}
