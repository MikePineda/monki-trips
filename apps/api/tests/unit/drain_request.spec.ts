import { PassThrough } from 'node:stream'
import { test } from '@japa/runner'
import { drainRequest } from '#exceptions/drain_request'

const LIMITS = { maxBytes: 100, timeoutMs: 1_000 }

test.group('drainRequest', () => {
  test('reads what is left of a paused body until it ends', async ({ assert }) => {
    const body = new PassThrough()
    body.pause()
    body.write('x'.repeat(40))
    const drained = drainRequest(body, LIMITS)
    body.end('x'.repeat(40))

    await drained

    assert.isTrue(body.readableEnded)
  })

  test('a body that already ended or was destroyed resolves at once', async ({ assert }) => {
    const ended = new PassThrough()
    ended.resume().end()
    await new Promise((resolve) => ended.once('end', resolve))
    const destroyed = new PassThrough().destroy()

    await Promise.all([drainRequest(ended, LIMITS), drainRequest(destroyed, LIMITS)])

    assert.isTrue(ended.readableEnded)
  })

  test('stops reading past the byte limit', async ({ assert }) => {
    const body = new PassThrough()
    body.write('x'.repeat(101))

    await drainRequest(body, LIMITS)

    assert.isFalse(body.readableEnded)
    assert.isTrue(body.isPaused())
    assert.equal(body.listenerCount('data'), 0)
  })

  test('stops waiting for a client that sends nothing more', async ({ assert }) => {
    const body = new PassThrough()

    await drainRequest(body, { maxBytes: 100, timeoutMs: 5 })

    assert.isFalse(body.readableEnded)
    assert.isTrue(body.isPaused())
  })

  test('a client that goes away ends the wait', async ({ assert }) => {
    const body = new PassThrough()
    const drained = drainRequest(body, LIMITS)
    body.destroy()

    await drained

    assert.isTrue(body.destroyed)
  })
})
