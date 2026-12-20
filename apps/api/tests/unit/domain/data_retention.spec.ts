import { test } from '@japa/runner'
import { deletionDate } from '#domain/account_deletion'
import {
  isAccountDue,
  isTripDue,
  isTripRestorable,
  pushIdleCutoff,
  syncHorizon,
} from '#domain/data_retention'
import { tripPurgeDate } from '#domain/trip_lifecycle'

const NOW = new Date('2027-03-01T10:00:00Z')
const SECOND = 1000
const before = (date: Date, ms = SECOND) => new Date(date.getTime() - ms)
const after = (date: Date, ms = SECOND) => new Date(date.getTime() + ms)

test.group('Data retention', () => {
  test('a deleted trip is due at its purge date, not a second before', ({ assert }) => {
    const purgeAfter = tripPurgeDate(NOW)
    const trip = { deletedAt: NOW, purgeAfter, purgeStartedAt: null }

    assert.isFalse(isTripDue(trip, before(purgeAfter)))
    assert.isTrue(isTripDue(trip, purgeAfter))
    assert.isTrue(isTripDue(trip, after(purgeAfter)))
  })

  test('a live trip, or one without a purge date, is never due', ({ assert }) => {
    const purgeStartedAt = null
    assert.isFalse(isTripDue({ deletedAt: null, purgeAfter: before(NOW), purgeStartedAt }, NOW))
    assert.isFalse(isTripDue({ deletedAt: before(NOW), purgeAfter: null, purgeStartedAt }, NOW))
    assert.isFalse(isTripDue({ deletedAt: null, purgeAfter: null, purgeStartedAt }, NOW))
  })

  test('a trip can be restored until its purge date, and never once a purge claimed it', ({
    assert,
  }) => {
    const purgeAfter = tripPurgeDate(NOW)
    const trip = { deletedAt: NOW, purgeAfter, purgeStartedAt: null }

    assert.isTrue(isTripRestorable(trip, before(purgeAfter)))
    assert.isFalse(isTripRestorable(trip, purgeAfter))
    assert.isFalse(isTripRestorable({ ...trip, purgeStartedAt: NOW }, before(purgeAfter)))
    assert.isTrue(isTripDue({ ...trip, purgeStartedAt: NOW }, before(purgeAfter)))
  })

  test('an account is due at its scheduled date, with no days added', ({ assert }) => {
    const deletionScheduledAt = deletionDate(NOW)

    assert.equal(deletionScheduledAt.toISOString(), '2027-03-31T10:00:00.000Z')
    const account = { deletionScheduledAt, purgeStartedAt: null }
    assert.isFalse(isAccountDue(account, before(deletionScheduledAt)))
    assert.isTrue(isAccountDue(account, deletionScheduledAt))
    assert.isFalse(isAccountDue({ deletionScheduledAt: null, purgeStartedAt: null }, NOW))
  })

  test('an account a purge claimed is due even if its deletion was cancelled elsewhere', ({
    assert,
  }) => {
    assert.isTrue(isAccountDue({ deletionScheduledAt: null, purgeStartedAt: NOW }, NOW))
  })

  test('sync forgets after ninety days: tombstones, stored answers and cursors alike', ({
    assert,
  }) => {
    assert.equal(syncHorizon(NOW).toISOString(), '2026-12-01T10:00:00.000Z')
  })

  test('idle push subscriptions are kept for thirty days', ({ assert }) => {
    assert.equal(pushIdleCutoff(NOW).toISOString(), '2027-01-30T10:00:00.000Z')
  })
})
