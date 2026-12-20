import { SYNC_PURGE_HORIZON_DAYS } from '@monkitrips/shared'

/**
 * When deleted or spent data is due to be removed for good. Every rule is a
 * pure function of `now`; the purge services select with the cutoffs and
 * ask the `is...Due` functions again on the locked row.
 */

/** How long the idempotency log of `POST /sync/push` is kept. */
export const SYNC_MUTATION_DAYS = 30

/** A push subscription with this many failed sends is a candidate for removal... */
export const PUSH_FAILURE_LIMIT = 5

/** ...once it has also been idle (no successful send) for this long. */
export const PUSH_IDLE_DAYS = 30

const DAY_MS = 24 * 60 * 60_000

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS)
}

/** Tombstones with `deleted_at` before this are due: every device that missed them resyncs in full. */
export function tombstoneCutoff(now: Date): Date {
  return daysBefore(now, SYNC_PURGE_HORIZON_DAYS)
}

/** `sync_mutations` rows created before this are due. */
export function syncMutationCutoff(now: Date): Date {
  return daysBefore(now, SYNC_MUTATION_DAYS)
}

/** Failing push subscriptions last used (or created) before this are due. */
export function pushIdleCutoff(now: Date): Date {
  return daysBefore(now, PUSH_IDLE_DAYS)
}

/** A trip is due once it is deleted and its restore window has ended. */
export function isTripDue(
  trip: { deletedAt: Date | null; purgeAfter: Date | null },
  now: Date
): boolean {
  if (!trip.deletedAt || !trip.purgeAfter) return false
  return trip.purgeAfter.getTime() <= now.getTime()
}

/** `deletionScheduledAt` already is the deadline (request + grace): no days are added here. */
export function isAccountDue(account: { deletionScheduledAt: Date | null }, now: Date): boolean {
  if (!account.deletionScheduledAt) return false
  return account.deletionScheduledAt.getTime() <= now.getTime()
}

/** Whether a soft-deleted row is past the sync horizon. A live row never is. */
export function isTombstoneDue(deletedAt: Date | null, now: Date): boolean {
  return deletedAt !== null && deletedAt.getTime() < tombstoneCutoff(now).getTime()
}
