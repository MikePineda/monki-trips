import { test } from '@japa/runner'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { DateTime } from 'luxon'
import type { ApiClient } from '@japa/api-client'
import app from '@adonisjs/core/services/app'
import drive from '@adonisjs/drive/services/main'
import db from '@adonisjs/lucid/services/db'
import PushSubscription from '#models/push_subscription'
import type Trip from '#models/trip'
import type User from '#models/user'
import { PULL_ENTITIES } from '#services/sync/entity_registry'
import { TOMBSTONE_TABLES } from '#services/purge/tombstone_tables'
import { actingAs } from '#tests/helpers/acting_as'
import { committedWork } from '#tests/helpers/committed_work'
import { purgeCounts, runDataPurge, runPushPrune } from '#tests/helpers/data_purge'
import { useFixedClock } from '#tests/helpers/fixed_clock'
import { addMember, makeTrip } from '#tests/helpers/make_trip'
import { makeUser } from '#tests/helpers/make_user'
import { pull } from '#tests/helpers/sync'
import { makeFile, makeTripRows } from '#tests/helpers/trip_rows'

const NOW = new Date('2027-03-01T10:00:00Z')
const SECOND = 1000
const DAY = 24 * 60 * 60 * SECOND

/** `NOW` moved by `ms` (negative: the past). */
const at = (ms: number) => new Date(NOW.getTime() + ms)
/** Exactly at the 90 day horizon (kept), and one second beyond it (due). */
const HORIZON = at(-90 * DAY)
const OLD = at(-90 * DAY - SECOND)

async function deleteTrip(trip: Trip, purgeAfter: Date): Promise<void> {
  trip.deletedAt = DateTime.fromJSDate(new Date(purgeAfter.getTime() - 30 * DAY))
  trip.purgeAfter = DateTime.fromJSDate(purgeAfter)
  await trip.save()
}

async function dueUser(deletionScheduledAt = NOW): Promise<User> {
  return makeUser({ deletionScheduledAt: DateTime.fromJSDate(deletionScheduledAt) })
}

async function exists(table: string, id: string, column = 'id'): Promise<boolean> {
  return (await db.from(table).where(column, id).first()) !== null
}

const fileExists = (key: string) => drive.use().exists(key)

async function syncMutation(user: User, trip: Trip, createdAt: Date): Promise<string> {
  const id = randomUUID()
  await db.table('sync_mutations').insert({
    id,
    user_id: user.id,
    trip_id: trip.id,
    status: 'applied',
    response: '{}',
    created_at: createdAt,
  })
  return id
}

async function userToken(
  user: User,
  dates: { expiresAt: Date; usedAt?: Date | null }
): Promise<string> {
  const id = randomUUID()
  await db.table('user_tokens').insert({
    id,
    user_id: user.id,
    purpose: 'verify_email',
    token_hash: id,
    expires_at: dates.expiresAt,
    used_at: dates.usedAt ?? null,
  })
  return id
}

/** A hash per table of everything in the database: two equal ones mean no row changed. */
async function fingerprint(): Promise<Record<string, string>> {
  const { rows } = await db.rawQuery(
    `select tablename from pg_tables where schemaname = 'public' order by tablename`
  )
  const hashes: Record<string, string> = {}
  for (const { tablename } of rows as { tablename: string }[]) {
    const result = await db.rawQuery(
      `select count(*) || ':' || coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as hash
       from "${tablename}" t`
    )
    hashes[tablename] = result.rows[0].hash as string
  }
  return hashes
}

/** Something due of every kind. Returns everything a log must not contain. */
async function seedOneOfEach(): Promise<{ secrets: string[]; keys: string[] }> {
  const owner = await makeUser({ displayName: 'Private Person' })
  const partner = await makeUser()
  const gone = await makeTrip(owner, { name: 'Private Getaway' })
  const goneFile = await makeFile(gone.id)
  await deleteTrip(gone, NOW)

  const live = await makeTrip(owner, { name: 'Still On' })
  const rows = await makeTripRows(live.id, OLD)
  await db
    .table('trip_members')
    .insert({ trip_id: live.id, user_id: partner.id, role: 'editor', deleted_at: OLD })
  const mutation = await syncMutation(owner, live, at(-31 * DAY))
  const token = await userToken(owner, { expiresAt: at(-1) })

  const leaving = await dueUser()
  const solo = await makeTrip(leaving, { name: 'Private Solo' })
  const soloFile = await makeFile(solo.id)
  const blocked = await dueUser()
  const shared = await makeTrip(blocked, { name: 'Private Shared' })
  await addMember(shared, partner)

  return {
    keys: [goneFile.key, rows.storageKey, soloFile.key],
    secrets: [
      'Private',
      'example.com',
      'trips/',
      ...[gone.id, live.id, solo.id, shared.id, owner.id, leaving.id, blocked.id],
      ...[goneFile.id, rows.documents, rows.expenses, soloFile.id, mutation, token],
    ],
  }
}

test.group('Data purge | report', (group) => {
  useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  for (const mode of [null, 'report'] as const) {
    test(`with DATA_PURGE ${mode ?? 'unset'} the counts are logged and no row or file changes`, async ({
      assert,
    }) => {
      const { keys, secrets } = await seedOneOfEach()
      const before = await fingerprint()

      const logs = await runDataPurge(NOW, { mode })

      assert.deepEqual(await fingerprint(), before)
      for (const key of keys) assert.isTrue(await fileExists(key))
      assert.lengthOf(logs.entries(), 1)
      assert.include(logs.entries()[0], { job: 'data:purge', mode: 'report' })
      assert.deepEqual(purgeCounts(logs), {
        trips: { trips: 1 },
        accounts: { accounts: 1, soloTrips: 1, blocked: 1 },
        tombstones: {
          tombstones: Object.fromEntries(
            TOMBSTONE_TABLES.map(({ table }) => [table, table === 'emergency_info' ? 0 : 1])
          ),
          held: 0,
          documentFiles: 1,
        },
        sync_mutations: { rows: 1 },
        user_tokens: { rows: 1 },
      })
      for (const secret of secrets) assert.notInclude(logs.text, secret)
    })
  }

  test('the report announces exactly what switching on then deletes', async ({ assert }) => {
    const { keys, secrets } = await seedOneOfEach()
    const reported = purgeCounts(await runDataPurge(NOW, { mode: 'report' }))

    const logs = await runDataPurge(NOW)

    const deleted = purgeCounts(logs)
    for (const [kind, counts] of Object.entries(reported)) {
      assert.containsSubset(deleted[kind], counts, kind)
    }
    for (const key of keys) assert.isFalse(await fileExists(key))
    for (const secret of secrets) assert.notInclude(logs.text, secret)
  })

  test('a second run finds nothing more to delete', async ({ assert }) => {
    await seedOneOfEach()
    await runDataPurge(NOW)
    const before = await fingerprint()

    const counts = purgeCounts(await runDataPurge(NOW))

    assert.deepEqual(await fingerprint(), before)
    assert.deepEqual(counts['trips'], { trips: 0, failed: 0 })
    assert.deepEqual(counts['accounts'], { accounts: 0, soloTrips: 0, blocked: 1, failed: 0 })
    assert.deepEqual(counts['sync_mutations'], { rows: 0 })
    assert.deepEqual(counts['user_tokens'], { rows: 0 })
  })
})

test.group('Data purge | trips', (group) => {
  useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  test('a deleted trip goes at its purge date with everything in it, not a second before', async ({
    assert,
  }) => {
    const owner = await makeUser()
    const due = await makeTrip(owner)
    const rows = await makeTripRows(due.id)
    const tomorrow = await makeTrip(owner)
    const live = await makeTrip(owner)
    await deleteTrip(due, NOW)
    await deleteTrip(tomorrow, at(SECOND))
    const liveFile = await makeFile(live.id)

    await runDataPurge(NOW)

    assert.isFalse(await exists('trips', due.id))
    for (const { table } of TOMBSTONE_TABLES) {
      assert.isFalse(await exists(table, due.id, 'trip_id'), table)
    }
    assert.isFalse(await fileExists(rows.storageKey))
    assert.isTrue(await exists('trips', tomorrow.id))
    assert.isTrue(await exists('trips', live.id))
    assert.isTrue(await fileExists(liveFile.key))
    assert.isTrue(await exists('users', owner.id))
  })

  test('a live trip is never due, whatever its purge date says', async ({ assert }) => {
    const trip = await makeTrip(await makeUser())
    await db.from('trips').where('id', trip.id).update({ purge_after: OLD })

    await runDataPurge(NOW)

    assert.isTrue(await exists('trips', trip.id))
  })

  test('files of soft-deleted documents go too, and each file goes before the row', async ({
    assert,
  }) => {
    const trip = await makeTrip(await makeUser())
    const files = [await makeFile(trip.id), await makeFile(trip.id, at(-DAY))]
    await deleteTrip(trip, NOW)
    const rowsAtDeletion: boolean[] = []

    await runDataPurge(NOW, {
      beforeFileDelete: async () => {
        rowsAtDeletion.push(await exists('trips', trip.id))
      },
    })

    assert.deepEqual(rowsAtDeletion, [true, true])
    for (const file of files) assert.isFalse(await fileExists(file.key))
    assert.isFalse(await exists('trips', trip.id))
  })

  test('a file that is already missing counts as deleted', async ({ assert }) => {
    const trip = await makeTrip(await makeUser())
    const file = await makeFile(trip.id)
    await drive.use().delete(file.key)
    await deleteTrip(trip, NOW)

    await runDataPurge(NOW)

    assert.isFalse(await exists('trips', trip.id))
  })

  test('when the storage fails the trip stays, the others go, and the next run retries', async ({
    assert,
  }) => {
    const owner = await makeUser()
    const broken = await makeTrip(owner)
    const file = await makeFile(broken.id)
    const healthy = await makeTrip(owner)
    await deleteTrip(broken, at(-DAY))
    await deleteTrip(healthy, NOW)

    const logs = await runDataPurge(NOW, {
      beforeFileDelete: (key) => {
        throw new Error(`cannot reach ${key}`)
      },
    })

    assert.isTrue(await exists('trips', broken.id))
    assert.isTrue(await fileExists(file.key))
    assert.isFalse(await exists('trips', healthy.id))
    assert.deepEqual(purgeCounts(logs)['trips'], { trips: 1, failed: 1 })
    assert.include(logs.text, 'a document file could not be deleted')
    for (const secret of [file.key, file.id, broken.id, 'trips/']) {
      assert.notInclude(logs.text, secret)
    }

    await runDataPurge(NOW)

    assert.isFalse(await exists('trips', broken.id))
    assert.isFalse(await fileExists(file.key))
  })

  test('a trip that stays half-way keeps only documents that still open', async ({ assert }) => {
    const trip = await makeTrip(await makeUser())
    const files = [await makeFile(trip.id), await makeFile(trip.id), await makeFile(trip.id)]
    await deleteTrip(trip, NOW)
    let calls = 0

    await runDataPurge(NOW, {
      beforeFileDelete: () => {
        calls += 1
        if (calls === 2) throw new Error('storage down')
      },
    })

    assert.equal(calls, 2)
    const live = (await db
      .from('documents')
      .where('trip_id', trip.id)
      .whereNull('deleted_at')
      .select('storage_key')) as { storage_key: string }[]
    assert.lengthOf(live, 2)
    for (const { storage_key: key } of live) assert.isTrue(await fileExists(key))
    const gone = files.filter((file) => !live.some((row) => row.storage_key === file.key))
    assert.isFalse(await fileExists(gone[0].key))
  })

  test('a trip restored between the selection and its turn survives with its files', async ({
    assert,
  }) => {
    const owner = await makeUser()
    const first = await makeTrip(owner)
    await makeFile(first.id)
    const second = await makeTrip(owner)
    const file = await makeFile(second.id)
    await deleteTrip(first, at(-DAY))
    await deleteTrip(second, NOW)

    await runDataPurge(NOW, {
      // Both trips are selected; the second is restored while the first one goes.
      beforeFileDelete: async () => {
        await db
          .from('trips')
          .where('id', second.id)
          .update({ deleted_at: null, purge_after: null })
      },
    })

    assert.isFalse(await exists('trips', first.id))
    assert.isTrue(await exists('trips', second.id))
    assert.isTrue(await fileExists(file.key))
  })
})

test.group('Data purge | accounts', (group) => {
  useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  test('an account goes at its scheduled date with its solo trips, not a second before', async ({
    assert,
  }) => {
    const due = await dueUser()
    const solo = await makeTrip(due)
    const file = await makeFile(solo.id)
    const deletedSolo = await makeTrip(due)
    await deleteTrip(deletedSolo, at(10 * DAY))
    const waiting = await dueUser(at(SECOND))
    const waitingTrip = await makeTrip(waiting)
    const staying = await makeUser()

    const counts = purgeCounts(await runDataPurge(NOW))

    assert.deepEqual(counts['accounts'], { accounts: 1, soloTrips: 2, blocked: 0, failed: 0 })
    assert.isFalse(await exists('users', due.id))
    assert.isFalse(await exists('trips', solo.id))
    assert.isFalse(await exists('trips', deletedSolo.id))
    assert.isFalse(await fileExists(file.key))
    assert.isTrue(await exists('users', waiting.id))
    assert.isTrue(await exists('trips', waitingTrip.id))
    assert.isTrue(await exists('users', staying.id))
  })

  test('a trip the account only edited keeps its content, its people and its files', async ({
    assert,
  }) => {
    const owner = await makeUser()
    const leaving = await dueUser()
    const trip = await makeTrip(owner)
    await addMember(trip, leaving)
    const rows = await makeTripRows(trip.id)
    const traveller = await db.from('travellers').where('user_id', leaving.id).first()

    await runDataPurge(NOW)

    assert.isFalse(await exists('users', leaving.id))
    assert.isTrue(await exists('trips', trip.id))
    for (const [table, id] of Object.entries(rows)) {
      if (table !== 'storageKey') assert.isTrue(await exists(table, id), table)
    }
    assert.isTrue(await fileExists(rows.storageKey))
    const kept = await db.from('travellers').where('id', traveller.id).first()
    assert.include(kept, { user_id: null, deleted_at: null })
  })

  test('the only owner of a trip other people use is skipped, and nothing of theirs changes', async ({
    assert,
  }) => {
    const owner = await dueUser()
    const shared = await makeTrip(owner)
    await addMember(shared, await makeUser())
    const solo = await makeTrip(owner)
    const file = await makeFile(solo.id)
    const before = await fingerprint()

    const counts = purgeCounts(await runDataPurge(NOW))

    assert.deepEqual(counts['accounts'], { accounts: 0, soloTrips: 0, blocked: 1, failed: 0 })
    assert.deepEqual(await fingerprint(), before)
    assert.isTrue(await fileExists(file.key))
  })

  test('someone who left a trip is not a member: the trip is a solo trip again', async ({
    assert,
  }) => {
    const owner = await dueUser()
    const trip = await makeTrip(owner)
    const former = await addMember(trip, await makeUser())
    former.deletedAt = DateTime.fromJSDate(at(-DAY))
    await former.save()

    await runDataPurge(NOW)

    assert.isFalse(await exists('users', owner.id))
    assert.isFalse(await exists('trips', trip.id))
  })

  test('a person who left a shared trip does not take it along', async ({ assert }) => {
    const former = await dueUser()
    const trip = await makeTrip(await makeUser())
    const membership = await addMember(trip, former)
    membership.deletedAt = DateTime.fromJSDate(at(-DAY))
    await membership.save()

    await runDataPurge(NOW)

    assert.isFalse(await exists('users', former.id))
    assert.isTrue(await exists('trips', trip.id))
  })

  test('an account whose deletion is cancelled between the selection and its turn survives', async ({
    assert,
  }) => {
    const first = await dueUser(at(-DAY))
    const firstTrip = await makeTrip(first)
    await makeFile(firstTrip.id)
    const second = await dueUser()
    const trip = await makeTrip(second)
    const file = await makeFile(trip.id)

    await runDataPurge(NOW, {
      beforeFileDelete: async () => {
        await db.from('users').where('id', second.id).update({ deletion_scheduled_at: null })
      },
    })

    assert.isFalse(await exists('users', first.id))
    assert.isTrue(await exists('users', second.id))
    assert.isTrue(await exists('trips', trip.id))
    assert.isTrue(await fileExists(file.key))
  })

  test('when the storage fails the account and the trip stay for the next run', async ({
    assert,
  }) => {
    const user = await dueUser()
    const trip = await makeTrip(user)
    const file = await makeFile(trip.id)

    const logs = await runDataPurge(NOW, {
      beforeFileDelete: () => {
        throw new Error('storage down')
      },
    })

    assert.deepEqual(purgeCounts(logs)['accounts'], {
      accounts: 0,
      soloTrips: 0,
      blocked: 0,
      failed: 1,
    })
    assert.isTrue(await exists('users', user.id))
    assert.isTrue(await exists('trips', trip.id))
    assert.isTrue(await exists('documents', file.id))

    await runDataPurge(NOW)
    assert.isFalse(await exists('users', user.id))
    assert.isFalse(await fileExists(file.key))
  })
})

test.group('Data purge | bookkeeping', (group) => {
  useFixedClock(group, NOW)

  test('sync mutations go once they are older than thirty days', async ({ assert }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    const old = await syncMutation(user, trip, at(-30 * DAY - SECOND))
    const kept = await syncMutation(user, trip, at(-30 * DAY))

    await runDataPurge(NOW)

    assert.isFalse(await exists('sync_mutations', old))
    assert.isTrue(await exists('sync_mutations', kept))
  })

  test('tokens go when they were used or have expired, never while they still work', async ({
    assert,
  }) => {
    const user = await makeUser()
    const expired = await userToken(user, { expiresAt: NOW })
    const used = await userToken(user, { expiresAt: at(DAY), usedAt: at(-SECOND) })
    const valid = await userToken(user, { expiresAt: at(SECOND) })

    await runDataPurge(NOW)

    assert.isFalse(await exists('user_tokens', expired))
    assert.isFalse(await exists('user_tokens', used))
    assert.isTrue(await exists('user_tokens', valid))
  })

  test('bulk rows go batch by batch up to the cap of the run; the next run takes the rest', async ({
    assert,
  }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    for (let index = 0; index < 7; index += 1) await syncMutation(user, trip, at(-40 * DAY))
    const limits = { rowsPerBatch: 2, rowsPerRun: 5 }

    const first = purgeCounts(await runDataPurge(NOW, { limits }))
    const second = purgeCounts(await runDataPurge(NOW, { limits }))

    assert.deepEqual(first['sync_mutations'], { rows: 5 })
    assert.deepEqual(second['sync_mutations'], { rows: 2 })
  })

  test('trips and accounts are capped per run, longest overdue first', async ({ assert }) => {
    const owner = await makeUser()
    const trips = [await makeTrip(owner), await makeTrip(owner), await makeTrip(owner)]
    for (const [index, trip] of trips.entries()) await deleteTrip(trip, at(-index * DAY))
    const accounts = [await dueUser(at(-DAY)), await dueUser()]

    await runDataPurge(NOW, { limits: { itemsPerRun: 1 } })

    assert.isFalse(await exists('trips', trips[2].id))
    assert.isTrue(await exists('trips', trips[1].id))
    assert.isTrue(await exists('trips', trips[0].id))
    assert.isFalse(await exists('users', accounts[0].id))
    assert.isTrue(await exists('users', accounts[1].id))
  })

  test('a run whose time is up starts nothing more', async ({ assert }) => {
    await seedOneOfEach()
    const before = await fingerprint()

    await runDataPurge(NOW, { limits: { budgetMs: 0 } })

    assert.deepEqual(await fingerprint(), before)
  })
})

test.group('Data purge | tombstones', (group) => {
  useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  test('the purge knows every synced table and every foreign key between them', async ({
    assert,
  }) => {
    const synced = Object.values(PULL_ENTITIES)
      .map((spec) => spec.table)
      .filter((table) => table !== 'trips')
    assert.sameMembers(
      TOMBSTONE_TABLES.map(({ table }) => table),
      synced
    )

    const { rows } = await db.rawQuery(
      `select c.conrelid::regclass::text as child, a.attname as column_name,
              c.confrelid::regclass::text as parent
       from pg_constraint c
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
       where c.contype = 'f'`
    )
    const actual = (rows as { child: string; column_name: string; parent: string }[])
      .filter((key) => synced.includes(key.parent))
      .map((key) => `${key.child}.${key.column_name} -> ${key.parent}`)
    const known = TOMBSTONE_TABLES.flatMap((entry) =>
      entry.referencedBy.map((ref) => `${ref.table}.${ref.column} -> ${entry.table}`)
    )
    assert.sameMembers(known, actual)

    const order = TOMBSTONE_TABLES.map(({ table }) => table)
    for (const entry of TOMBSTONE_TABLES) {
      for (const ref of entry.referencedBy) {
        assert.isBelow(order.indexOf(ref.table), order.indexOf(entry.table), 'children first')
      }
    }
  })

  test('tombstones of every table go past ninety days; at ninety days and live rows stay', async ({
    assert,
  }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)
    const old = await makeTripRows(trip.id, OLD)
    const recent = await makeTripRows(trip.id, HORIZON)
    const live = await makeTripRows(trip.id)
    const memberships = [await addMember(trip, await makeUser())]
    memberships.push(await addMember(trip, await makeUser()))
    for (const [index, deletedAt] of [OLD, HORIZON].entries()) {
      await db
        .from('trip_members')
        .where('id', memberships[index].id)
        .update({ deleted_at: deletedAt })
    }

    await runDataPurge(NOW)

    for (const table of Object.keys(old) as (keyof typeof old)[]) {
      if (table === 'storageKey') continue
      assert.isFalse(await exists(table, old[table]), `old ${table}`)
      assert.isTrue(await exists(table, recent[table]), `recent ${table}`)
      assert.isTrue(await exists(table, live[table]), `live ${table}`)
    }
    assert.isFalse(await fileExists(old.storageKey))
    assert.isTrue(await fileExists(recent.storageKey))
    assert.isTrue(await fileExists(live.storageKey))
    assert.isFalse(await exists('trip_members', memberships[0].id))
    assert.isTrue(await exists('trip_members', memberships[1].id))
    assert.isTrue(await exists('trips', trip.id))
  })

  test('a deleted trip waits for its own date however old it is', async ({ assert }) => {
    const trip = await makeTrip(await makeUser())
    await db
      .from('trips')
      .where('id', trip.id)
      .update({ deleted_at: OLD, purge_after: at(SECOND) })

    await runDataPurge(NOW)

    assert.isTrue(await exists('trips', trip.id))
  })

  test('a document row stays when its file cannot be deleted; the others go', async ({
    assert,
  }) => {
    const trip = await makeTrip(await makeUser())
    const broken = await makeFile(trip.id, OLD)
    const healthy = await makeFile(trip.id, OLD)
    const link = randomUUID()
    await db.table('documents').insert({
      id: link,
      trip_id: trip.id,
      kind: 'link',
      title: 'Map',
      url: 'https://example.com/map',
      deleted_at: OLD,
    })

    const logs = await runDataPurge(NOW, {
      beforeFileDelete: (key) => {
        if (key === broken.key) throw new Error(`cannot reach ${key}`)
      },
    })

    assert.isTrue(await exists('documents', broken.id))
    assert.isTrue(await fileExists(broken.key))
    assert.isFalse(await exists('documents', healthy.id))
    assert.isFalse(await fileExists(healthy.key))
    assert.isFalse(await exists('documents', link))
    assert.include(purgeCounts(logs)['tombstones'], { failed: 1, documentFiles: 1 })
    assert.notInclude(logs.text, broken.id)

    await runDataPurge(NOW)
    assert.isFalse(await exists('documents', broken.id))
    assert.isFalse(await fileExists(broken.key))
  })

  test('a tombstone live rows point at is held, so no live row is lost or changed', async ({
    assert,
  }) => {
    const trip = await makeTrip(await makeUser())
    const rows = await makeTripRows(trip.id)
    const linked = ['stops', 'travellers', 'budget_categories', 'events', 'documents'] as const
    for (const table of linked) {
      await db.from(table).where('id', rows[table]).update({ deleted_at: OLD })
    }
    const before = await fingerprint()

    const counts = purgeCounts(await runDataPurge(NOW))

    assert.deepEqual(await fingerprint(), before)
    assert.include(counts['tombstones'], { held: linked.length, documentFiles: 1 })
    // The bytes of a deleted document do not wait for a link to its row.
    assert.isFalse(await fileExists(rows.storageKey))

    await db.from('tasks').where('id', rows.tasks).delete()
    await db.from('segment_seats').where('id', rows.segment_seats).delete()
    await runDataPurge(NOW)
    assert.isFalse(await exists('documents', rows.documents))
  })

  test('held documents never use up the run', async ({ assert }) => {
    const trip = await makeTrip(await makeUser())
    const held = await makeFile(trip.id, OLD)
    await db.table('tasks').insert({ trip_id: trip.id, title: 'T', source_document_id: held.id })
    const free = await makeFile(trip.id, at(-200 * DAY))

    await runDataPurge(NOW, { limits: { itemsPerRun: 1 } })

    assert.isFalse(await exists('documents', free.id))
  })
})

type Change = { entity: string; row: Record<string, unknown> }

/** What a device keeps: the live rows, by entity and id. */
class Device {
  readonly rows = new Map<string, unknown>()
  cursor: string | undefined

  constructor(
    private readonly client: ApiClient,
    private readonly user: User
  ) {}

  /** Pulls every page and applies it; returns the changes it received. */
  async sync(): Promise<Change[]> {
    const received: Change[] = []
    let hasMore = true
    while (hasMore) {
      const response = await pull(this.client, this.user, { cursor: this.cursor })
      response.assertStatus(200)
      const data = response.body().data as { changes: Change[]; cursor: string; hasMore: boolean }
      for (const change of data.changes) {
        const key = `${change.entity}:${String(change.row.id ?? change.row.tripId)}`
        if (change.row.deletedAt) this.rows.delete(key)
        else this.rows.set(key, change.row)
      }
      received.push(...data.changes)
      this.cursor = data.cursor
      hasMore = data.hasMore
    }
    return received
  }
}

test.group('Data purge | sync', (group) => {
  const clock = useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  test('a purge of tombstones sends nothing to a live device, which stays equal to a new one', async ({
    client,
    assert,
  }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    await makeTripRows(trip.id, OLD)
    const mixed = await makeTripRows(trip.id)
    for (const table of ['events', 'travellers', 'budget_categories'] as const) {
      await db.from(table).where('id', mixed[table]).update({ deleted_at: OLD })
    }
    const device = new Device(client, user)
    await device.sync()
    // One transaction writes everything here, so the snapshot's cursor sits before its tombstones.
    await device.sync()
    const before = [...device.rows.entries()]
    assert.isNotEmpty(before)

    const counts = purgeCounts(await runDataPurge(NOW))

    assert.include(counts['tombstones'], { held: 3 })
    assert.deepEqual(await device.sync(), [])
    assert.deepEqual([...device.rows.entries()], before)
    const fresh = new Device(client, user)
    await fresh.sync()
    assert.sameDeepMembers([...device.rows.entries()], [...fresh.rows.entries()])
  })

  test('a device inside the horizon got every tombstone before it was purged; an older one resyncs', async ({
    client,
    assert,
  }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    const rows = await makeTripRows(trip.id)
    const device = new Device(client, user)
    clock.at = new Date(OLD.getTime() - SECOND)
    await device.sync()
    for (const { table } of TOMBSTONE_TABLES) {
      if (table in rows) {
        const id = rows[table as keyof typeof rows]
        await db.from(table).where('id', id).update({ deleted_at: OLD })
      }
    }
    clock.at = NOW
    await runDataPurge(NOW)

    const response = await pull(client, user, { cursor: device.cursor })

    response.assertStatus(410)
    response.assertBodyContains({ code: 'E_SYNC_CURSOR_EXPIRED' })
    const resynced = new Device(client, user)
    await resynced.sync()
    assert.isFalse(resynced.rows.has(`event:${rows.events}`))
    assert.isFalse(resynced.rows.has(`expense:${rows.expenses}`))
  })

  test('when an account goes, its travellers in shared trips reach the other devices unlinked', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const leaving = await dueUser()
    const trip = await makeTrip(owner)
    await addMember(trip, leaving)
    const rows = await makeTripRows(trip.id)
    await db.from('expenses').where('id', rows.expenses).update({ created_by: leaving.id })
    const device = new Device(client, owner)
    await device.sync()

    await runDataPurge(NOW)
    const changes = await device.sync()

    assert.isEmpty(changes.filter((change) => change.row.deletedAt))
    const traveller = changes.find((change) => change.entity === 'traveller')
    assert.include(traveller?.row, { userId: null, displayName: leaving.displayName })
    assert.isTrue(device.rows.has(`expense:${rows.expenses}`))
  })
})

/**
 * The purge and a request at the same moment, each on its own connection:
 * the request must wait for the row lock the purge holds while it deletes
 * the files.
 */
test.group('Data purge | races', (group) => {
  useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  /** Runs the purge, calls `request` while the first file is being deleted, and waits for both. */
  async function during<T>(request: () => PromiseLike<T>): Promise<{ answer: T; waited: boolean }> {
    let pending: Promise<T> | undefined
    let waited = false
    await runDataPurge(NOW, {
      beforeFileDelete: async () => {
        if (pending) return
        pending = Promise.resolve(request())
        waited = await Promise.race([pending.then(() => false), sleep(400, true)])
      },
    })
    return { answer: await pending!, waited }
  }

  test('restoring a trip that is being purged waits and then answers 404', async ({
    client,
    assert,
  }) => {
    await committedWork(async (scope) => {
      const owner = await scope.user()
      const trip = await makeTrip(owner)
      const file = await makeFile(trip.id)
      await deleteTrip(trip, NOW)

      const { answer, waited } = await during(() =>
        actingAs(client.post(`/api/v1/trips/${trip.id}/restore`), owner)
      )

      assert.isTrue(waited)
      answer.assertStatus(404)
      answer.assertBodyContains({ code: 'E_ROW_NOT_FOUND' })
      assert.isFalse(await exists('trips', trip.id))
      assert.isFalse(await fileExists(file.key))
    })
  })

  test('cancelling the deletion of an account that is being purged waits for the trip that goes, and keeps the account', async ({
    client,
    assert,
  }) => {
    await committedWork(async (scope) => {
      const user = await scope.user()
      const trip = await makeTrip(user)
      await makeFile(trip.id)
      user.deletionScheduledAt = DateTime.fromJSDate(NOW)
      await user.save()

      const { answer, waited } = await during(() =>
        actingAs(client.post('/api/v1/me/restore'), user)
      )

      assert.isTrue(waited)
      assert.isFalse(await exists('trips', trip.id))
      // The cancellation and the last step race for the lock: whoever wins, the answer is true.
      assert.equal(answer.status(), (await exists('users', user.id)) ? 200 : 401)
    })
  })

  test('nobody joins a solo trip while it is being purged with its account', async ({ assert }) => {
    await committedWork(async (scope) => {
      const leaving = await scope.user()
      const guest = await scope.user()
      const trip = await makeTrip(leaving)
      await makeFile(trip.id)
      leaving.deletionScheduledAt = DateTime.fromJSDate(NOW)
      await leaving.save()

      let failed = false
      await during(() =>
        addMember(trip, guest).then(
          () => undefined,
          () => {
            failed = true
          }
        )
      )

      assert.isTrue(failed)
      assert.isFalse(await exists('trips', trip.id))
      assert.isTrue(await exists('users', guest.id))
      assert.isFalse(await exists('trip_members', guest.id, 'user_id'))
    })
  })
})

test.group('Push prune', (group) => {
  useFixedClock(group, NOW)

  async function subscription(values: {
    failures: number
    lastUsedAt: Date | null
    createdAt: Date
  }): Promise<string> {
    const user = await makeUser()
    const row = await PushSubscription.create({
      userId: user.id,
      endpoint: `https://push.example.com/send/${randomUUID()}`,
      p256dh: 'p256dh-key',
      auth: 'auth-secret',
    })
    await db.from('push_subscriptions').where('id', row.id).update({
      failures: values.failures,
      last_used_at: values.lastUsedAt,
      created_at: values.createdAt,
    })
    return row.id
  }

  const LONG_AGO = at(-200 * DAY)
  const IDLE = at(-30 * DAY - SECOND)

  test('a subscription goes after five failures and more than thirty idle days', async ({
    assert,
  }) => {
    const gone = [
      await subscription({ failures: 5, lastUsedAt: IDLE, createdAt: LONG_AGO }),
      await subscription({ failures: 9, lastUsedAt: null, createdAt: IDLE }),
    ]
    const kept = [
      await subscription({ failures: 4, lastUsedAt: IDLE, createdAt: LONG_AGO }),
      await subscription({ failures: 5, lastUsedAt: at(-30 * DAY), createdAt: LONG_AGO }),
      await subscription({ failures: 5, lastUsedAt: null, createdAt: at(-30 * DAY) }),
      await subscription({ failures: 0, lastUsedAt: null, createdAt: LONG_AGO }),
    ]

    const logs = await runPushPrune(NOW)

    for (const id of gone) assert.isFalse(await exists('push_subscriptions', id))
    for (const id of kept) assert.isTrue(await exists('push_subscriptions', id))
    assert.deepEqual(purgeCounts(logs), { push_subscriptions: { rows: 2 } })
  })

  for (const mode of [null, 'report'] as const) {
    test(`with DATA_PURGE ${mode ?? 'unset'} it only logs how many there are`, async ({
      assert,
    }) => {
      const id = await subscription({ failures: 5, lastUsedAt: IDLE, createdAt: LONG_AGO })

      const logs = await runPushPrune(NOW, { mode })

      assert.isTrue(await exists('push_subscriptions', id))
      assert.deepEqual(purgeCounts(logs), { push_subscriptions: { rows: 1 } })
      assert.notInclude(logs.text, id)
      assert.notInclude(logs.text, 'push.example.com')
    })
  }
})
