import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import limiter from '@adonisjs/limiter/services/main'

test.group('Limiter under test', () => {
  const throttle = () => limiter.use({ requests: 5, duration: '15 mins' })
  const backendPid = async (): Promise<number> => {
    const { rows } = await db.rawQuery('select pg_backend_pid() as pid')
    return rows[0].pid
  }

  test("throttles count inside the running test's transaction, not an earlier test's", async ({
    assert,
    cleanup,
  }) => {
    await throttle().increment('earlier')
    const earlierPid = await backendPid()
    await db.rollbackGlobalTransaction()

    // The next test opens its transaction on another connection: keep the earlier one busy.
    const pool = db.connection().getWriteClient().client
    const held: { processID: number; query: (sql: string) => Promise<{ rows: unknown[] }> }[] = []
    cleanup(async () => {
      for (const connection of held) await pool.releaseConnection(connection)
    })
    do held.push(await pool.acquireConnection())
    while (held.at(-1)!.processID !== earlierPid && held.length < 5)
    await db.beginGlobalTransaction()
    assert.notEqual(await backendPid(), earlierPid)

    await throttle().increment('now')

    const outside = await held[0].query('select key from rate_limits')
    assert.isEmpty(outside.rows, 'nothing is committed behind the test')
    assert.lengthOf(await db.from('rate_limits').select('key'), 1)
  })
})
