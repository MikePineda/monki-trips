import { test } from '@japa/runner'
import { deletionDate } from '#domain/account_deletion'
import {
  isAccountDue,
  isTombstoneDue,
  isTripDue,
  pushIdleCutoff,
  syncMutationCutoff,
  tombstoneCutoff,
} from '#domain/data_retention'
import { tripPurgeDate } from '#domain/trip_lifecycle'

const NOW = new Date('2027-03-01T10:00:00Z')
const SECOND = 1000
const before = (date: Date, ms = SECOND) => new Date(date.getTime() - ms)
const after = (date: Date, ms = SECOND) => new Date(date.getTime() + ms)

test.group('Data retention', () => {
  test('a deleted trip is due at its purge date, not a second before', ({ assert }) => {
    const purgeAfter = tripPurgeDate(NOW)
    const trip = { deletedAt: NOW, purgeAfter }

    assert.isFalse(isTripDue(trip, before(purgeAfter)))
    assert.isTrue(isTripDue(trip, purgeAfter))
    assert.isTrue(isTripDue(trip, after(purgeAfter)))
  })

  test('a live trip, or one without a purge date, is never due', ({ assert }) => {
    assert.isFalse(isTripDue({ deletedAt: null, purgeAfter: before(NOW) }, NOW))
    assert.isFalse(isTripDue({ deletedAt: before(NOW), purgeAfter: null }, NOW))
    assert.isFalse(isTripDue({ deletedAt: null, purgeAfter: null }, NOW))
  })

  test('an account is due at its scheduled date, with no days added', ({ assert }) => {
    const deletionScheduledAt = deletionDate(NOW)

    assert.equal(deletionScheduledAt.toISOString(), '2027-03-31T10:00:00.000Z')
    assert.isFalse(isAccountDue({ deletionScheduledAt }, before(deletionScheduledAt)))
    assert.isTrue(isAccountDue({ deletionScheduledAt }, deletionScheduledAt))
    assert.isFalse(isAccountDue({ deletionScheduledAt: null }, NOW))
  })

  test('a tombstone is due only once it is older than ninety days', ({ assert }) => {
    const cutoff = tombstoneCutoff(NOW)

    assert.equal(cutoff.toISOString(), '2026-12-01T10:00:00.000Z')
    assert.isFalse(isTombstoneDue(after(cutoff), NOW))
    assert.isFalse(isTombstoneDue(cutoff, NOW))
    assert.isTrue(isTombstoneDue(before(cutoff), NOW))
    assert.isFalse(isTombstoneDue(null, NOW))
  })

  test('sync mutations and idle push subscriptions are kept for thirty days', ({ assert }) => {
    assert.equal(syncMutationCutoff(NOW).toISOString(), '2027-01-30T10:00:00.000Z')
    assert.equal(pushIdleCutoff(NOW).toISOString(), '2027-01-30T10:00:00.000Z')
  })
})
