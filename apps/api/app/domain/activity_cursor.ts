/**
 * The opaque cursor of the activity feed: the id of the last line served,
 * wrapped in base64url so a client never builds one. It is not signed: it
 * only says where to resume inside a trip the caller was already allowed to
 * read. A text the feed did not issue decodes to null, and so does an id
 * that does not fit a bigint, so the query never sees a value it cannot cast.
 */
const PREFIX = 'activity:'
const ID = /^[1-9]\d{0,18}$/
/** 2^63 − 1, the largest `bigint`. */
const MAX_ID = 9_223_372_036_854_775_807n

export function encodeActivityCursor(id: string): string {
  return Buffer.from(`${PREFIX}${id}`, 'utf8').toString('base64url')
}

/** The id behind a cursor, or null when the feed did not issue it. */
export function decodeActivityCursor(cursor: string): string | null {
  const text = Buffer.from(cursor, 'base64url').toString('utf8')
  if (!text.startsWith(PREFIX)) return null
  const id = text.slice(PREFIX.length)
  if (!ID.test(id) || BigInt(id) > MAX_ID) return null
  // Buffer skips characters outside the alphabet: only the exact text counts.
  return encodeActivityCursor(id) === cursor ? id : null
}
