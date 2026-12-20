import { test } from '@japa/runner'
import { DateTime } from 'luxon'
import type { ApiClient } from '@japa/api-client'
import type { DeletedTrip } from '@monkitrips/shared'
import type Trip from '#models/trip'
import type User from '#models/user'
import { actingAs } from '#tests/helpers/acting_as'
import { expectStatus } from '#tests/helpers/expect_status'
import { useFixedClock } from '#tests/helpers/fixed_clock'
import { addMember, makeTrip } from '#tests/helpers/make_trip'
import { makeUser } from '#tests/helpers/make_user'

const NOW = new Date('2026-11-07T10:00:00Z')
const DAY = 24 * 60 * 60_000

async function deletedTrips(client: ApiClient, user: User): Promise<DeletedTrip[]> {
  const response = await expectStatus(actingAs(client.get('/api/v1/trips/deleted'), user), 200)
  return response.body().data as DeletedTrip[]
}

async function deletedTrip(owner: User, name: string, purgeAfter: Date): Promise<Trip> {
  const trip = await makeTrip(owner, { name })
  trip.deletedAt = DateTime.fromJSDate(new Date(purgeAfter.getTime() - 30 * DAY))
  trip.purgeAfter = DateTime.fromJSDate(purgeAfter)
  return trip.save()
}

test.group('Recently deleted trips', (group) => {
  const clock = useFixedClock(group, NOW)

  test('the owner finds a deleted trip with its dates and deadline, and not once it is restored', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner, { name: 'Old Harbour' })
    assert.deepEqual(await deletedTrips(client, owner), [])

    await expectStatus(actingAs(client.delete(`/api/v1/trips/${trip.id}`), owner), 204)

    assert.deepEqual(await deletedTrips(client, owner), [
      {
        id: trip.id,
        name: 'Old Harbour',
        startsOn: '2027-01-20',
        endsOn: '2027-02-06',
        deletedAt: '2026-11-07T10:00:00.000+00:00',
        purgeAfter: '2026-12-07T10:00:00.000+00:00',
      },
    ])

    await expectStatus(actingAs(client.post(`/api/v1/trips/${trip.id}/restore`), owner), 200)
    assert.deepEqual(await deletedTrips(client, owner), [])
  })

  test('newest deletion first, and none whose deadline has come', async ({ client, assert }) => {
    const owner = await makeUser()
    await deletedTrip(owner, 'Older', new Date(NOW.getTime() + DAY))
    await deletedTrip(owner, 'Newest', new Date(NOW.getTime() + 9 * DAY))
    await deletedTrip(owner, 'Last second', new Date(NOW.getTime() + 1000))
    await deletedTrip(owner, 'Due', NOW)
    await makeTrip(owner, { name: 'Live' })

    const names = async () => {
      const trips = await deletedTrips(client, owner)
      return trips.map((trip) => trip.name)
    }

    assert.deepEqual(await names(), ['Newest', 'Older', 'Last second'])
    clock.advance(1000)
    assert.deepEqual(await names(), ['Newest', 'Older'])
  })

  test('a trip can be restored until its deadline, not from then on, whether or not the purge ran', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const inTime = await deletedTrip(owner, 'In time', new Date(NOW.getTime() + 1000))
    const late = await deletedTrip(owner, 'Late', NOW)

    await expectStatus(actingAs(client.post(`/api/v1/trips/${inTime.id}/restore`), owner), 200)
    const response = await expectStatus(
      actingAs(client.post(`/api/v1/trips/${late.id}/restore`), owner),
      404
    )

    assert.equal(response.body().code, 'E_ROW_NOT_FOUND')
    await late.refresh()
    assert.isNotNull(late.deletedAt)
  })

  test('an editor, a former owner and a stranger do not see it', async ({ client, assert }) => {
    const owner = await makeUser()
    const editor = await makeUser()
    const former = await makeUser()
    const trip = await makeTrip(owner)
    await addMember(trip, editor)
    const membership = await addMember(trip, former)
    membership.merge({ role: 'owner', deletedAt: DateTime.fromJSDate(NOW) })
    await membership.save()
    await expectStatus(actingAs(client.delete(`/api/v1/trips/${trip.id}`), owner), 204)

    for (const person of [editor, former, await makeUser()]) {
      assert.deepEqual(await deletedTrips(client, person), [])
    }
    assert.lengthOf(await deletedTrips(client, owner), 1)
  })

  test('it needs a signed-in account with a verified address', async ({ client }) => {
    await expectStatus(client.get('/api/v1/trips/deleted'), 401)
    const unverified = await makeUser({ emailVerifiedAt: null })
    await expectStatus(actingAs(client.get('/api/v1/trips/deleted'), unverified), 403)
  })
})
