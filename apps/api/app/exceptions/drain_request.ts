import type { Readable } from 'node:stream'

/** How much of a refused body is read before answering anyway, and for how long. */
export const DRAIN_LIMITS = { maxBytes: 10 * 1024 * 1024, timeoutMs: 5_000 }

/**
 * Reads and throws away what is left of a request body, so the answer to a
 * refused upload reaches the client. The body parser refuses an oversized
 * body from its `Content-Length`, before reading it; answering then makes
 * Node close a `Connection: close` socket with unread bytes, and the client
 * sees a reset connection instead of the 413. Bounded in bytes and time: a
 * client that keeps sending is answered (and cut off) all the same.
 */
export function drainRequest(
  body: Readable,
  limits: { maxBytes: number; timeoutMs: number } = DRAIN_LIMITS
): Promise<void> {
  if (body.readableEnded || body.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    let read = 0
    const onData = (chunk: Buffer | string) => {
      read += chunk.length
      if (read > limits.maxBytes) finish()
    }
    const finish = () => {
      clearTimeout(timer)
      body.off('data', onData).off('end', finish).off('close', finish).off('error', finish)
      body.pause()
      resolve()
    }
    const timer = setTimeout(finish, limits.timeoutMs)
    body.on('data', onData).on('end', finish).on('close', finish).on('error', finish)
    body.resume()
  })
}
