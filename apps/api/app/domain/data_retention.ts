import { SYNC_PURGE_HORIZON_DAYS } from '@monkitrips/shared'

/**
 * When deleted or spent data is due to be removed for good. Every rule is a
 * pure function of `now`; the purge services select with the cutoffs and
 * ask the `is...Due` functions again on the locked row.
 */

/** A push subscription with this many failed sends is a candidate for removal... */
export const PUSH_FAILURE_LIMIT = 5

/** ...once it has also been idle (no successful send) for this long. */
export const PUSH_IDLE_DAYS = 30

const DAY_MS = 24 * 60 * 60_000

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS)
}

/**
 * The one line between what sync still knows and what it has forgotten.
 * Tombstones (`deleted_at`) and the idempotency log of `POST /sync/push`
 * (`created_at`) before it are due; a pull cursor older than it starts over;
 * and a change made before it creates no row, since the tombstone that
 * would refuse it may be gone.
 */
export function syncHorizon(now: Date): Date {
  return daysBefore(now, SYNC_PURGE_HORIZON_DAYS)
}

/** Failing push subscriptions last used (or created) before this are due. */
export function pushIdleCutoff(now: Date): Date {
  return daysBefore(now, PUSH_IDLE_DAYS)
}

export interface TripDates {
  deletedAt: Date | null
  purgeAfter: Date | null
  /** When a purge claimed it; null while it can still be kept. */
  purgeStartedAt: Date | null
}

/** A trip is due once it is deleted and its restore window has ended, or once a purge claimed it. */
export function isTripDue(trip: TripDates, now: Date): boolean {
  if (trip.purgeStartedAt) return true
  if (!trip.deletedAt || !trip.purgeAfter) return false
  return trip.purgeAfter.getTime() <= now.getTime()
}

/** Whether the trip can come back: until its deadline, whether or not the purge has run. */
export function isTripRestorable(trip: TripDates, now: Date): boolean {
  return !isTripDue(trip, now)
}

/**
 * `deletionScheduledAt` already is the deadline (request + grace): no days
 * are added here. An account a purge claimed is due whatever it says.
 */
export function isAccountDue(
  account: { deletionScheduledAt: Date | null; purgeStartedAt: Date | null },
  now: Date
): boolean {
  if (account.purgeStartedAt) return true
  if (!account.deletionScheduledAt) return false
  return account.deletionScheduledAt.getTime() <= now.getTime()
}
