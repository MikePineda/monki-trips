import { test } from '@japa/runner'
import app from '@adonisjs/core/services/app'
import i18nManager from '@adonisjs/i18n/services/main'
import db from '@adonisjs/lucid/services/db'
import { ToolInputError } from '#services/assistant/assistant_tool'
import { MutationDryRun } from '#services/assistant/mutation_dry_run'
import { makeTrip } from '#tests/helpers/make_trip'
import { makeUser } from '#tests/helpers/make_user'
import { mutation, pushApplied } from '#tests/helpers/sync'

test.group('Mutation dry run', () => {
  test('the deletion of a row the trip has no trace of is refused, never proposed', async ({
    client,
    assert,
  }) => {
    const owner = await makeUser()
    const trip = await makeTrip(owner)
    const stop = mutation(trip.id, 'stop', { name: 'Harbour Town' })
    await pushApplied(client, owner, stop)
    const dryRun = await app.container.make(MutationDryRun)
    const i18n = i18nManager.locale('en')

    const real = await dryRun.run(owner, trip, i18n, () => [
      mutation(trip.id, 'stop', {}, { id: stop.id, op: 'delete' }),
    ])
    const refused = await dryRun
      .run(owner, trip, i18n, () => [mutation(trip.id, 'stop', {}, { op: 'delete' })])
      .catch((error: unknown) => error)

    assert.equal(real.results[0].status, 'applied')
    assert.instanceOf(refused, ToolInputError)
    assert.match((refused as ToolInputError).message, /no longer exists/)
    const [row] = await db.from('stops').where('id', stop.id)
    assert.isNull(row.deleted_at)
  })
})
