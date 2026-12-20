import { test } from '@japa/runner'
import { randomUUID } from 'node:crypto'
import db from '@adonisjs/lucid/services/db'
import type { ApiClient } from '@japa/api-client'
import type { TripActivityEntry } from '@monkitrips/shared'
import type User from '#models/user'
import { actingAs } from '#tests/helpers/acting_as'
import { useFixedClock } from '#tests/helpers/fixed_clock'
import { addMember, makeTrip } from '#tests/helpers/make_trip'
import { makeUser } from '#tests/helpers/make_user'
import { mutation, pushApplied } from '#tests/helpers/sync'

function feed(client: ApiClient, user: User, tripId: string, cursor?: string) {
  const request = actingAs(client.get(`/api/v1/trips/${tripId}/activity`), user)
  return cursor === undefined ? request : request.qs({ cursor })
}

/** Writes `count` activity rows straight to the table and returns their ids, oldest first. */
async function writeLines(tripId: string, actor: User | null, count: number): Promise<string[]> {
  const rows = (await db
    .table('trip_activity')
    .multiInsert(
      Array.from({ length: count }, () => ({
        trip_id: tripId,
        actor_user_id: actor?.id ?? null,
        entity: 'task',
        entity_id: randomUUID(),
        action: 'updated',
        fields: ['doneAt'],
      }))
    )
    .returning('id')) as { id: string }[]
  return rows.map((row) => String(row.id))
}

test.group('Trip activity', (group) => {
  useFixedClock(group)

  test('both members see who changed what, newest first, with field names and never values', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser({ displayName: 'Owner' })
    const partner = await makeUser({ displayName: 'Partner' })
    const trip = await makeTrip(owner)
    await addMember(trip, partner)
    const task = mutation(trip.id, 'task', { title: 'Secret plan' })
    await pushApplied(client, owner, task)
    await pushApplied(
      client,
      partner,
      mutation(trip.id, 'task', { notes: 'Secret note' }, { id: task.id })
    )

    const response = await feed(client, partner, trip.id)

    response.assertStatus(200)
    const { data, metadata } = response.body() as {
      data: TripActivityEntry[]
      metadata: { nextCursor: string | null }
    }
    assert.lengthOf(data, 2)
    const [newest, oldest] = data
    assert.deepInclude(newest, {
      tripId: trip.id,
      actorUserId: partner.id,
      actorName: 'Partner',
      entity: 'task',
      entityId: task.id,
      action: 'updated',
      fields: ['notes'],
      via: 'app',
    })
    assert.deepInclude(oldest, { actorName: 'Owner', action: 'created' })
    assert.isString(newest.id)
    assert.equal(new Date(newest.createdAt).toISOString(), newest.createdAt)
    assert.deepEqual(metadata, { nextCursor: null })
    assert.notInclude(response.text(), 'Secret')
  })

  test('pages by cursor without gaps or duplicates, even when new lines land in between', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)
    const written = await writeLines(trip.id, owner, 120)

    const seen: string[] = []
    const sizes: number[] = []
    let cursor: string | null | undefined
    do {
      const response = await feed(client, owner, trip.id, cursor ?? undefined)
      response.assertStatus(200)
      const ids = response.body().data.map((entry: TripActivityEntry) => entry.id)
      seen.push(...ids)
      sizes.push(ids.length)
      cursor = response.body().metadata.nextCursor
      await writeLines(trip.id, owner, 1)
    } while (cursor)

    assert.deepEqual(sizes, [50, 50, 20])
    assert.deepEqual(seen, written.toReversed())
  })

  test('a feed that ends exactly on a page has no next cursor', async ({ client, assert }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)
    await writeLines(trip.id, owner, 50)

    const response = await feed(client, owner, trip.id)

    assert.lengthOf(response.body().data, 50)
    assert.isNull(response.body().metadata.nextCursor)
  })

  test('lines of another trip never appear, not even through its cursor', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)
    const other = await makeTrip(owner, { name: 'Other' })
    const mine = await writeLines(trip.id, owner, 2)
    await writeLines(other.id, owner, 60)
    const otherPage = await feed(client, owner, other.id)

    const first = await feed(client, owner, trip.id)
    const withOtherCursor = await feed(client, owner, trip.id, otherPage.body().metadata.nextCursor)

    for (const response of [first, withOtherCursor]) {
      response.assertStatus(200)
      assert.deepEqual(
        response.body().data.map((entry: TripActivityEntry) => entry.id),
        mine.toReversed()
      )
    }
  })

  test('the actor name is null once the account is gone', async ({ client, assert }) => {
    const owner = await makeUser()
    const leaver = await makeUser({ displayName: 'Leaver' })
    const trip = await makeTrip(owner)
    await writeLines(trip.id, leaver, 1)
    await db.from('users').where('id', leaver.id).delete()

    const response = await feed(client, owner, trip.id)

    assert.deepInclude(response.body().data[0], { actorUserId: null, actorName: null })
  })

  test('a change an accepted proposal made says it came via the assistant', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)
    await db.table('trip_activity').insert({
      trip_id: trip.id,
      actor_user_id: owner.id,
      entity: 'event',
      entity_id: randomUUID(),
      action: 'created',
      via: 'assistant',
    })

    const response = await feed(client, owner, trip.id)

    assert.equal(response.body().data[0].via, 'assistant')
  })

  test('a cursor the feed did not issue answers 422 on the field', async ({ client }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)

    for (const cursor of ['nope', '50', 'x'.repeat(500)]) {
      const response = await feed(client, owner, trip.id, cursor)
      response.assertStatus(422)
      response.assertBodyContains({ errors: [{ field: 'cursor' }] })
    }
  })

  test('needs a session, and a trip the caller is a member of', async ({ client }) => {
    const owner = await makeUser()
    const stranger = await makeUser()
    const trip = await makeTrip(owner)

    const signedOut = await client.get(`/api/v1/trips/${trip.id}/activity`)
    const outside = await feed(client, stranger, trip.id)

    signedOut.assertStatus(401)
    outside.assertStatus(404)
    outside.assertBodyContains({ code: 'E_ROW_NOT_FOUND' })
  })
})
