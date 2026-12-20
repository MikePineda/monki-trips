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
import { addMember, makeInvitation, makeTrip } from '#tests/helpers/make_trip'
import { TEST_PASSWORD, makeUser } from '#tests/helpers/make_user'
import { mutation, pull, pushApplied, pushOne } from '#tests/helpers/sync'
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

/** A storage that takes the first calls and refuses from the `nth` on. */
function refuseFrom(nth: number): () => void {
  let calls = 0
  return () => {
    calls += 1
    if (calls >= nth) throw new Error('storage down')
  }
}

/** Resolves when a connection of this database waits for a row lock, or when `work` ends. */
async function waitsForALock(work: Promise<unknown>): Promise<void> {
  let ended = false
  void work.catch(() => undefined).then(() => (ended = true))
  for (let attempt = 0; attempt < 200 && !ended; attempt += 1) {
    const { rows } = await db.rawQuery<{ rows: { waiting: string }[] }>(
      `select count(*) as waiting from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`
    )
    if (Number(rows[0].waiting) > 0) return
    await sleep(25)
  }
  if (!ended) throw new Error('nothing waits for a lock')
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

/** What the report must say about `seedOneOfEach`, number by number. */
const REPORT = {
  trips: { trips: 2, files: 2 },
  accounts: { accounts: 4, soloTrips: 3, files: 3, blocked: 2 },
  tombstones: {
    tombstones: Object.fromEntries(
      TOMBSTONE_TABLES.map(({ table }) => [table, table === 'emergency_info' ? 0 : 1])
    ),
    held: 0,
    documentFiles: 1,
  },
  sync_mutations: { rows: 1 },
  user_tokens: { rows: 1 },
}

/**
 * Something due of every kind, each also inside a trip or an account that
 * goes as a whole, where it must not be counted again. Returns everything a
 * log must not contain and the files that must go and stay.
 */
async function seedOneOfEach(): Promise<{ secrets: string[]; keys: string[]; kept: string[] }> {
  const owner = await makeUser({ displayName: 'Private Person' })
  const partner = await makeUser()

  // A due trip: its old tombstones and bookkeeping go with it.
  const gone = await makeTrip(owner, { name: 'Private Getaway' })
  const goneFile = await makeFile(gone.id)
  const goneRows = await makeTripRows(gone.id, OLD)
  await syncMutation(owner, gone, OLD)
  await deleteTrip(gone, NOW)

  // A live trip with old tombstones.
  const live = await makeTrip(owner, { name: 'Still On' })
  const liveFile = await makeFile(live.id)
  const rows = await makeTripRows(live.id, OLD)
  await db
    .table('trip_members')
    .insert({ trip_id: live.id, user_id: partner.id, role: 'editor', deleted_at: OLD })
  const mutationId = await syncMutation(owner, live, OLD)
  const token = await userToken(owner, { expiresAt: at(-1) })

  // A due account with a solo trip; its token and its mutation elsewhere go with it.
  const leaving = await dueUser()
  const solo = await makeTrip(leaving, { name: 'Private Solo' })
  const soloFile = await makeFile(solo.id)
  const soloRows = await makeTripRows(solo.id, OLD)
  await userToken(leaving, { expiresAt: at(-1) })
  await syncMutation(leaving, live, OLD)

  // Two due accounts that only share trips with each other: both go, and the trips too.
  const [first, second] = [await dueUser(), await dueUser()]
  const theirs = await makeTrip(first, { name: 'Private Couple' })
  await addMember(theirs, second)
  const theirFile = await makeFile(theirs.id)
  const back = await makeTrip(second, { name: 'Private Return' })
  await addMember(back, first)

  // A due account whose shared trip is itself due: the trip rule takes it first.
  const heir = await dueUser()
  const ended = await makeTrip(heir, { name: 'Private Ended' })
  await addMember(ended, partner)
  await deleteTrip(ended, NOW)

  // One that owns a trip somebody still uses, and one that owns a trip that one uses.
  const blocked = await dueUser()
  const shared = await makeTrip(blocked, { name: 'Private Shared' })
  await addMember(shared, partner)
  const sharedFile = await makeFile(shared.id)
  const tied = await dueUser()
  const tiedTrip = await makeTrip(tied, { name: 'Private Tied' })
  await addMember(tiedTrip, blocked)

  return {
    keys: [
      goneFile.key,
      goneRows.storageKey,
      rows.storageKey,
      soloFile.key,
      soloRows.storageKey,
      theirFile.key,
    ],
    kept: [liveFile.key, sharedFile.key],
    secrets: [
      'Private',
      'example.com',
      'trips/',
      ...[gone, live, solo, theirs, back, ended, shared, tiedTrip].map((trip) => trip.id),
      ...[owner, partner, leaving, first, second, heir, blocked, tied].map((user) => user.id),
      ...[goneFile.id, rows.documents, rows.expenses, soloFile.id, mutationId, token],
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
      const { keys, kept, secrets } = await seedOneOfEach()
      const before = await fingerprint()

      const logs = await runDataPurge(NOW, { mode })

      assert.deepEqual(await fingerprint(), before)
      for (const key of [...keys, ...kept]) assert.isTrue(await fileExists(key))
      assert.lengthOf(logs.entries(), 1)
      assert.include(logs.entries()[0], { job: 'data:purge', mode: 'report' })
      assert.deepEqual(purgeCounts(logs), REPORT)
      for (const secret of secrets) assert.notInclude(logs.text, secret)
    })
  }

  test('the report announces exactly what switching on then deletes', async ({ assert }) => {
    const { keys, kept, secrets } = await seedOneOfEach()
    const reported = purgeCounts(await runDataPurge(NOW, { mode: 'report' }))
    const rowsOf = async (table: string) => {
      const [{ count }] = await db.from(table).count('* as count')
      return Number(count)
    }
    const before = { trips: await rowsOf('trips'), users: await rowsOf('users') }

    const logs = await runDataPurge(NOW)

    assert.deepEqual(purgeCounts(logs), {
      ...reported,
      trips: { ...reported['trips'], failed: 0, unfinished: 0 },
      accounts: { ...reported['accounts'], failed: 0, unfinished: 0 },
      tombstones: { ...reported['tombstones'], failed: 0 },
    })
    // The numbers are also what really went.
    assert.equal(before.trips - (await rowsOf('trips')), 2 + 3)
    assert.equal(before.users - (await rowsOf('users')), 4)
    assert.lengthOf(keys, 2 + 3 + 1)
    for (const key of keys) assert.isFalse(await fileExists(key))
    for (const key of kept) assert.isTrue(await fileExists(key))
    for (const secret of secrets) assert.notInclude(logs.text, secret)
  })

  test('a second run finds nothing more to delete', async ({ assert }) => {
    await seedOneOfEach()
    await runDataPurge(NOW)
    const before = await fingerprint()

    const counts = purgeCounts(await runDataPurge(NOW))

    assert.deepEqual(await fingerprint(), before)
    assert.deepEqual(counts['trips'], { trips: 0, files: 0, failed: 0, unfinished: 0 })
    assert.deepEqual(counts['accounts'], {
      accounts: 0,
      soloTrips: 0,
      files: 0,
      blocked: 2,
      failed: 0,
      unfinished: 0,
    })
    assert.deepEqual(counts['sync_mutations'], { rows: 0 })
    assert.deepEqual(counts['user_tokens'], { rows: 0 })
  })
})

test.group('Data purge | trips', (group) => {
  const clock = useFixedClock(group, NOW)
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
    assert.include(purgeCounts(logs)['trips'], { trips: 1, failed: 1 })
    assert.include(logs.text, 'a document file could not be deleted')
    for (const secret of [file.key, file.id, broken.id, 'trips/']) {
      assert.notInclude(logs.text, secret)
    }

    await runDataPurge(NOW)

    assert.isFalse(await exists('trips', broken.id))
    assert.isFalse(await fileExists(file.key))
  })

  const halfway = {
    'the storage deletes a file and its answer times out': {
      afterFileDelete: () => {
        throw new Error('timeout')
      },
    },
    'the process dies between two files': { dieAfter: 1 },
    'the storage refuses the second file': {
      beforeFileDelete: refuseFrom(2),
    },
  }
  for (const [name, storage] of Object.entries(halfway)) {
    test(`a trip left half-way because ${name} never comes back, and the next run finishes it`, async ({
      client,
      assert,
    }) => {
      const owner = await makeUser()
      const trip = await makeTrip(owner)
      const files = [await makeFile(trip.id), await makeFile(trip.id), await makeFile(trip.id)]
      await deleteTrip(trip, NOW)

      await runDataPurge(NOW, storage)

      const left = await Promise.all(files.map((file) => fileExists(file.key)))
      assert.lengthOf(
        left.filter((exists_) => !exists_),
        1
      )
      const restore = await actingAs(client.post(`/api/v1/trips/${trip.id}/restore`), owner)
      restore.assertStatus(404)
      restore.assertBodyContains({ code: 'E_ROW_NOT_FOUND' })
      const row = await db.from('trips').where('id', trip.id).first()
      assert.isNotNull(row.deleted_at)

      await runDataPurge(at(DAY))

      assert.isFalse(await exists('trips', trip.id))
      for (const file of files) assert.isFalse(await fileExists(file.key))
    })
  }

  test('the files go one by one while there is time; the trip waits and the next run goes on', async ({
    assert,
  }) => {
    const trip = await makeTrip(await makeUser())
    const files = [await makeFile(trip.id), await makeFile(trip.id), await makeFile(trip.id)]
    await deleteTrip(trip, NOW)

    const logs = await runDataPurge(NOW, {
      limits: { budgetMs: 15 * SECOND },
      beforeFileDelete: () => clock.advance(10 * SECOND),
    })

    const left = await Promise.all(files.map((file) => fileExists(file.key)))
    assert.lengthOf(left.filter(Boolean), 1)
    assert.isTrue(await exists('trips', trip.id))
    assert.deepEqual(purgeCounts(logs)['trips'], { trips: 0, files: 2, failed: 0, unfinished: 1 })

    await runDataPurge(at(DAY))
    assert.isFalse(await exists('trips', trip.id))
  })

  test('a trip with more files than one run deletes goes on where it stopped, and ends', async ({
    assert,
  }) => {
    const trip = await makeTrip(await makeUser())
    for (let file = 0; file < 5; file += 1) await makeFile(trip.id)
    await deleteTrip(trip, NOW)
    const twoFiles = {
      limits: { budgetMs: 15 * SECOND },
      beforeFileDelete: () => clock.advance(10 * SECOND),
    }

    const runs: unknown[] = []
    for (const day of [0, 1, 2]) {
      runs.push(purgeCounts(await runDataPurge(at(day * DAY), twoFiles))['trips'])
    }

    assert.deepEqual(runs, [
      { trips: 0, files: 2, failed: 0, unfinished: 1 },
      { trips: 0, files: 2, failed: 0, unfinished: 1 },
      { trips: 1, files: 1, failed: 0, unfinished: 0 },
    ])
    assert.isFalse(await exists('trips', trip.id))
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

    assert.include(counts['accounts'], { accounts: 1, soloTrips: 2, blocked: 0, failed: 0 })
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

    assert.include(counts['accounts'], { accounts: 0, soloTrips: 0, blocked: 1, failed: 0 })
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

  test('two due accounts that share a trip go together or not at all', async ({ assert }) => {
    const before = await dueUser(at(-DAY))
    const theirs = await makeTrip(before)
    await makeFile(theirs.id)
    const owner = await dueUser()
    const member = await dueUser()
    const trip = await makeTrip(owner)
    await addMember(trip, member)
    const file = await makeFile(trip.id)

    await runDataPurge(NOW, {
      // The member changes their mind after the selection: the trip has a user again.
      beforeFileDelete: async () => {
        await db.from('users').where('id', member.id).update({ deletion_scheduled_at: null })
      },
    })

    assert.isFalse(await exists('users', before.id))
    assert.isTrue(await exists('users', owner.id))
    assert.isTrue(await exists('users', member.id))
    assert.isTrue(await fileExists(file.key))
    assert.lengthOf(
      await db.from('trip_members').where('trip_id', trip.id).whereNull('deleted_at'),
      2
    )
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

    assert.include(purgeCounts(logs)['accounts'], {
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

test.group('Data purge | claimed accounts', (group) => {
  useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  const halfway = {
    'the storage deletes a file and its answer times out': {
      afterFileDelete: () => {
        throw new Error('timeout')
      },
    },
    'the process dies between two files': { dieAfter: 1 },
  }
  for (const [name, storage] of Object.entries(halfway)) {
    test(`an account left half-way because ${name} does not exist for anyone any more`, async ({
      client,
      assert,
    }) => {
      const user = await dueUser()
      const trip = await makeTrip(user)
      await makeFile(trip.id)
      await makeFile(trip.id)

      await runDataPurge(NOW, storage)

      assert.isTrue(await exists('users', user.id))
      const restore = await actingAs(client.post('/api/v1/me/restore'), user)
      restore.assertStatus(401)
      const tripRestore = await actingAs(client.post(`/api/v1/trips/${trip.id}/restore`), user)
      tripRestore.assertStatus(401)
      const login = await client
        .post('/api/v1/auth/login')
        .withCsrfToken()
        .json({ email: user.email, password: TEST_PASSWORD })
      login.assertStatus(401)
      login.assertBodyContains({ code: 'E_INVALID_CREDENTIALS' })

      // The address is free again: whoever signs up with it gets a new, empty account.
      const signup = await client.post('/api/v1/auth/signup').withCsrfToken().json({
        email: user.email,
        password: TEST_PASSWORD,
        displayName: 'New here',
      })
      signup.assertStatus(201)
      assert.notEqual(signup.body().data.id, user.id)

      await runDataPurge(at(DAY))

      assert.isFalse(await exists('users', user.id))
      assert.isFalse(await exists('trips', trip.id))
      assert.isTrue(await exists('users', signup.body().data.id))
    })
  }

  test('a claimed account keeps no link, device or membership, and nobody joins its trips', async ({
    client,
    assert,
  }) => {
    const user = await dueUser()
    const guest = await makeUser()
    const trip = await makeTrip(user)
    await makeFile(trip.id)
    const { token } = await makeInvitation(trip, user)
    await userToken(user, { expiresAt: at(DAY) })
    await PushSubscription.create({
      userId: user.id,
      endpoint: 'https://push.example.com/send/claimed',
      p256dh: 'p256dh-key',
      auth: 'auth-secret',
    })

    await runDataPurge(NOW, { beforeFileDelete: refuseFrom(1) })

    const accept = await actingAs(client.post(`/api/v1/invitations/${token}/accept`), guest)
    accept.assertStatus(404)
    const row = await db.from('trips').where('id', trip.id).first()
    assert.isNotNull(row.deleted_at)
    assert.isEmpty(await db.from('trip_members').where('trip_id', trip.id).whereNull('deleted_at'))
    assert.isTrue(await exists('users', user.id))
    assert.isFalse(await exists('user_tokens', user.id, 'user_id'))
    assert.isFalse(await exists('push_subscriptions', user.id, 'user_id'))
  })
})

test.group('Data purge | bookkeeping', (group) => {
  const clock = useFixedClock(group, NOW)
  group.teardown(() => rm(app.tmpPath('drive'), { recursive: true, force: true }))

  test('sync mutations go once they are older than the ninety days of the sync horizon', async ({
    assert,
  }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    const old = await syncMutation(user, trip, OLD)
    const kept = await syncMutation(user, trip, HORIZON)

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
    for (let index = 0; index < 7; index += 1) await syncMutation(user, trip, OLD)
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

  test('accounts that stay blocked never use up the run', async ({ assert }) => {
    for (const days of [9, 8]) {
      const blocked = await dueUser(at(-days * DAY))
      await addMember(await makeTrip(blocked), await makeUser())
    }
    const free = await dueUser()

    await runDataPurge(NOW, { limits: { itemsPerRun: 1 } })

    assert.isFalse(await exists('users', free.id))
  })

  test('a storage that hangs holds back only what has files', async ({ assert }) => {
    const owner = await makeUser()
    const live = await makeTrip(owner)
    const mutationId = await syncMutation(owner, live, OLD)
    const token = await userToken(owner, { expiresAt: at(-1) })
    const old = await makeTripRows(live.id, OLD)
    const withFile = await makeTrip(owner)
    await makeFile(withFile.id)
    await deleteTrip(withFile, at(-9 * DAY))
    const withoutFile = await makeTrip(owner)
    await deleteTrip(withoutFile, NOW)

    await runDataPurge(NOW, {
      limits: { budgetMs: 5 * SECOND },
      beforeFileDelete: () => {
        clock.advance(10 * SECOND)
        throw new Error('timeout')
      },
    })

    assert.isTrue(await exists('trips', withFile.id))
    assert.isFalse(await exists('trips', withoutFile.id))
    assert.isFalse(await exists('sync_mutations', mutationId))
    assert.isFalse(await exists('user_tokens', token))
    for (const table of ['expenses', 'tasks', 'phrase_cards'] as const) {
      assert.isFalse(await exists(table, old[table]), table)
    }
    assert.isTrue(await exists('documents', old.documents))
  })

  test('accounts without files do not wait behind a trip whose storage hangs', async ({
    assert,
  }) => {
    const owner = await makeUser()
    const hanging = await makeTrip(owner)
    await makeFile(hanging.id)
    await deleteTrip(hanging, at(-9 * DAY))
    const light = await dueUser()
    const solo = await makeTrip(light)
    const heavy = await dueUser()
    const withFile = await makeTrip(heavy)
    await makeFile(withFile.id)

    const logs = await runDataPurge(NOW, {
      limits: { budgetMs: 5 * SECOND },
      beforeFileDelete: () => {
        clock.advance(10 * SECOND)
        throw new Error('timeout')
      },
    })

    assert.isTrue(await exists('trips', hanging.id))
    assert.isFalse(await exists('users', light.id))
    assert.isFalse(await exists('trips', solo.id))
    assert.isTrue(await exists('users', heavy.id))
    assert.include(purgeCounts(logs)['accounts'], { accounts: 1, soloTrips: 1, blocked: 0 })
  })

  test('an account whose deleted trip has files goes in the same run, after that trip', async ({
    assert,
  }) => {
    const leaving = await dueUser()
    const trip = await makeTrip(leaving)
    await addMember(trip, await makeUser())
    await makeFile(trip.id)
    await deleteTrip(trip, NOW)

    const logs = await runDataPurge(NOW)

    assert.isFalse(await exists('trips', trip.id))
    assert.isFalse(await exists('users', leaving.id))
    assert.include(purgeCounts(logs)['trips'], { trips: 1, files: 1 })
    assert.include(purgeCounts(logs)['accounts'], { accounts: 1, soloTrips: 0, files: 0 })
  })

  test('the cap of a run counts what has files and what has none together', async ({ assert }) => {
    const owner = await makeUser()
    const light = await makeTrip(owner)
    const heavy = await makeTrip(owner)
    await makeFile(heavy.id)
    await deleteTrip(light, NOW)
    await deleteTrip(heavy, at(-DAY))

    await runDataPurge(NOW, { limits: { itemsPerRun: 1 } })

    assert.isFalse(await exists('trips', light.id))
    assert.isTrue(await exists('trips', heavy.id))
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

  test('when an account goes, the devices of the others lose the member, also after a missed transfer', async ({
    client,
    assert,
  }) => {
    const leaving = await makeUser()
    const staying = await makeUser()
    const trip = await makeTrip(leaving)
    await addMember(trip, staying)
    const edited = await makeTrip(staying)
    await addMember(edited, leaving)
    const device = new Device(client, staying)
    await device.sync()
    await device.sync()
    // The transfer and the deletion both happen while the device is away.
    const transfer = await actingAs(
      client.post(`/api/v1/trips/${trip.id}/transfer-ownership`),
      leaving
    ).json({ userId: staying.id })
    transfer.assertStatus(200)
    leaving.deletionScheduledAt = DateTime.fromJSDate(NOW)
    await leaving.save()

    await runDataPurge(NOW)
    await device.sync()

    assert.isFalse(await exists('users', leaving.id))
    const fresh = new Device(client, staying)
    await fresh.sync()
    assert.sameDeepMembers([...device.rows.entries()], [...fresh.rows.entries()])
    const members = [...device.rows.keys()].filter((key) => key.startsWith('member:'))
    assert.lengthOf(members, 2)
    const tombstones = await db.from('trip_members').whereIn('trip_id', [trip.id, edited.id])
    assert.lengthOf(
      tombstones.filter((row) => row.user_id === null && row.deleted_at !== null),
      2
    )
  })

  test('a creation sent again after its row was purged does not bring the row back', async ({
    client,
    assert,
  }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    const created = at(-91 * DAY)
    clock.at = created
    const stop = mutation(
      trip.id,
      'stop',
      { name: 'Harbour Town' },
      { changedAt: created.toISOString() }
    )
    await pushApplied(client, user, stop)
    await db.from('sync_mutations').where('id', stop.mutationId).update({ created_at: created })
    await db.from('stops').where('id', stop.id).update({ deleted_at: OLD })
    clock.at = NOW
    await runDataPurge(NOW)
    assert.isFalse(await exists('stops', stop.id))

    // The answer of the first delivery never reached the device.
    const again = await pushOne(client, user, stop)

    assert.equal(again.status, 'rejected')
    assert.equal(again.error?.code, 'E_CHANGE_TOO_OLD')
    assert.isFalse(await exists('stops', stop.id))
  })

  test('an edit of a row the server had does not bring the row back after its purge', async ({
    client,
    assert,
  }) => {
    const user = await makeUser()
    const trip = await makeTrip(user)
    const stop = mutation(
      trip.id,
      'stop',
      { name: 'Harbour Town' },
      { changedAt: OLD.toISOString() }
    )
    clock.at = at(-95 * DAY)
    await pushApplied(client, user, stop)
    await db.from('stops').where('id', stop.id).update({ deleted_at: OLD })
    clock.at = NOW
    await runDataPurge(NOW)
    assert.isFalse(await exists('stops', stop.id))

    // Made offline on a device that had the row, well inside the horizon.
    const edit = mutation(
      trip.id,
      'stop',
      { name: 'Harbour City' },
      { id: stop.id, changedAt: at(-85 * DAY).toISOString(), existing: true }
    )
    const answer = await pushOne(client, user, edit)

    assert.equal(answer.status, 'rejected')
    assert.equal(answer.error?.code, 'E_ROW_DELETED')
    assert.isFalse(await exists('stops', stop.id))
  })

  test('deleting a purged row answers the same as for an id that never existed or was purged elsewhere', async ({
    client,
    assert,
  }) => {
    const user = await makeUser()
    const other = await makeUser()
    const trip = await makeTrip(user)
    const otherTrip = await makeTrip(other)
    const changedAt = NOW.toISOString()
    const mine = mutation(trip.id, 'stop', { name: 'Harbour Town' }, { changedAt })
    const theirs = mutation(otherTrip.id, 'stop', { name: 'Harbour City' }, { changedAt })
    await pushApplied(client, user, mine)
    await pushApplied(client, other, theirs)
    await db.from('stops').whereIn('id', [mine.id, theirs.id]).update({ deleted_at: OLD })
    await runDataPurge(NOW)
    assert.isFalse(await exists('stops', mine.id))
    assert.isFalse(await exists('stops', theirs.id))

    const answers = []
    for (const id of [mine.id, theirs.id, randomUUID()]) {
      const { mutationId, ...answer } = await pushOne(
        client,
        user,
        mutation(trip.id, 'stop', {}, { id, op: 'delete' })
      )
      answers.push(answer)
    }

    assert.equal(answers[0].error?.code, 'E_ROW_DELETED')
    assert.deepEqual(answers[1], answers[0])
    assert.deepEqual(answers[2], answers[0])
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

    assert.deepEqual(
      changes.filter((change) => change.row.deletedAt).map((change) => change.entity),
      ['member']
    )
    const traveller = changes.find((change) => change.entity === 'traveller')
    assert.include(traveller?.row, { userId: null, displayName: leaving.displayName })
    assert.isTrue(device.rows.has(`expense:${rows.expenses}`))
  })
})

/**
 * The purge and a request at the same moment, each on its own connection.
 * The claim is committed before the first file goes, so no request waits
 * for the storage and none can bring the data back.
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
        waited = await Promise.race([pending.then(() => false), sleep(5000, true)])
      },
    })
    return { answer: await pending!, waited }
  }

  test('restoring a trip that is being purged answers 404 without waiting for the storage', async ({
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

      assert.isFalse(waited)
      answer.assertStatus(404)
      answer.assertBodyContains({ code: 'E_ROW_NOT_FOUND' })
      assert.isFalse(await exists('trips', trip.id))
      assert.isFalse(await fileExists(file.key))
    })
  })

  test('cancelling the deletion of an account that is being purged answers 401 without waiting', async ({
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

      assert.isFalse(waited)
      answer.assertStatus(401)
      assert.isFalse(await exists('trips', trip.id))
      assert.isFalse(await exists('users', user.id))
    })
  })

  test('nobody joins a solo trip while it is being purged with its account', async ({
    client,
    assert,
  }) => {
    await committedWork(async (scope) => {
      const leaving = await scope.user()
      const guest = await scope.user()
      const trip = await makeTrip(leaving)
      await makeFile(trip.id)
      const { token } = await makeInvitation(trip, leaving)
      leaving.deletionScheduledAt = DateTime.fromJSDate(NOW)
      await leaving.save()

      const { answer, waited } = await during(() =>
        actingAs(client.post(`/api/v1/invitations/${token}/accept`), guest)
      )

      assert.isFalse(waited)
      answer.assertStatus(404)
      assert.isFalse(await exists('trips', trip.id))
      assert.isTrue(await exists('users', guest.id))
      assert.isFalse(await exists('trip_members', guest.id, 'user_id'))
    })
  })

  test('a trip that reaches a due account during its claim is not taken from who joins it', async ({
    client,
    assert,
  }) => {
    await committedWork(async (scope) => {
      const leaving = await scope.user()
      const giver = await scope.user()
      const guest = await scope.user()
      const own = await makeTrip(leaving)
      const given = await makeTrip(giver)
      await addMember(given, leaving)
      leaving.deletionScheduledAt = DateTime.fromJSDate(NOW)
      await leaving.save()

      // The claim has read what the account owns and waits for its own trip.
      const holding = await db.transaction()
      await holding.from('trips').where('id', own.id).forUpdate().select('id')
      const purge = runDataPurge(NOW)
      await waitsForALock(purge)
      const transfer = await actingAs(
        client.post(`/api/v1/trips/${given.id}/transfer-ownership`),
        giver
      ).json({ userId: leaving.id })
      transfer.assertStatus(200)
      const left = await db
        .from('trip_members')
        .where({ trip_id: given.id, user_id: giver.id })
        .update({ deleted_at: NOW })
      assert.deepEqual([left].flat(), [1])
      // An invitation is being accepted: the trip is locked and the new member not committed yet.
      const accepting = await db.transaction()
      await accepting.from('trips').where('id', given.id).forUpdate().select('id')
      await accepting
        .table('trip_members')
        .insert({ trip_id: given.id, user_id: guest.id, role: 'editor' })
      await holding.commit()
      await waitsForALock(purge)
      await accepting.commit()
      await purge

      const [trip] = await db.from('trips').where('id', given.id)
      assert.isNull(trip.deleted_at)
      assert.isNull(trip.purge_started_at)
      const [member] = await db.from('trip_members').where({ trip_id: given.id, user_id: guest.id })
      assert.isNull(member.deleted_at)
      const [account] = await db.from('users').where('id', leaving.id)
      assert.isNull(account.purge_started_at)

      // From now on the trip has another member: the account waits for a new owner.
      const counts = purgeCounts(await runDataPurge(at(DAY)))
      assert.include(counts['accounts'], { accounts: 0, blocked: 1 })
      assert.isTrue(await exists('trips', own.id))
    })
  })

  test('while the storage hangs, what other people change still reaches their devices', async ({
    client,
    assert,
  }) => {
    await committedWork(async (scope) => {
      const owner = await scope.user()
      const gone = await makeTrip(owner)
      await makeFile(gone.id)
      await deleteTrip(gone, NOW)
      const other = await scope.user()
      const trip = await makeTrip(other)
      const device = new Device(client, other)
      await device.sync()
      await device.sync()
      const stop = mutation(
        trip.id,
        'stop',
        { name: 'Harbour Town' },
        { changedAt: NOW.toISOString() }
      )

      const { answer: received, waited } = await during(async () => {
        await pushApplied(client, other, stop)
        return device.sync()
      })

      assert.isFalse(waited)
      assert.include(
        received.map((change) => change.row.id),
        stop.id
      )
    })
  })

  test('while the storage hangs on an account, what other people change still reaches their devices', async ({
    client,
    assert,
  }) => {
    await committedWork(async (scope) => {
      const leaving = await scope.user()
      const solo = await makeTrip(leaving)
      await makeFile(solo.id)
      const tidy = await makeTrip(await scope.user())
      const old = await makeFile(tidy.id, OLD)
      leaving.deletionScheduledAt = DateTime.fromJSDate(NOW)
      await leaving.save()
      const other = await scope.user()
      const trip = await makeTrip(other)
      const device = new Device(client, other)
      await device.sync()
      await device.sync()

      // Once while the account's file goes, once while an old document's does.
      const missing: string[] = []
      await runDataPurge(NOW, {
        beforeFileDelete: async () => {
          const stop = mutation(
            trip.id,
            'stop',
            { name: 'Harbour Town' },
            { changedAt: NOW.toISOString() }
          )
          await pushApplied(client, other, stop)
          const received = await device.sync()
          if (!received.some((change) => change.row.id === stop.id)) missing.push(stop.id)
        },
      })

      assert.deepEqual(missing, [])
      assert.isFalse(await fileExists(old.key))
      assert.isFalse(await exists('users', leaving.id))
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
