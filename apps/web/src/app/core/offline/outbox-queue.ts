import { outboxMutation } from './mutation'
import type { OutboxRecord } from './records'

/** Attempts without an answer after which an entry stops holding its trip: it is the entry, not the network. */
export const HOLD_ATTEMPTS = 5

/** An entry that never gets an answer (the server fails on it): the rest goes before it. */
export function isStuck(entry: OutboxRecord): boolean {
  return entry.attempts >= HOLD_ATTEMPTS
}

/**
 * The pending entries nothing older holds back, oldest first. An entry that
 * got no answer holds the newer ones of its trip, so a leg never travels
 * before its event. A stuck one holds only what depends on it: changes of
 * the same row, changes that name it (a leg its event, a seat its leg) and
 * what depends on those in turn. Pure.
 */
export function freeEntries(pending: readonly OutboxRecord[]): OutboxRecord[] {
  const trips = new Set<string>()
  const rows = new Set<string>()
  const ids = new Set<string>()
  const free: OutboxRecord[] = []
  for (const entry of pending) {
    if (trips.has(entry.tripId)) {
      continue
    }
    const mutation = outboxMutation(entry)
    const row = mutation && `${mutation.entity}:${mutation.id}`
    const held = mutation !== null && (rows.has(row!) || names(mutation.changes, ids))
    if (!held) {
      free.push(entry)
      if (entry.attempts === 0) {
        continue
      }
      if (!isStuck(entry)) {
        trips.add(entry.tripId)
        continue
      }
    }
    if (mutation) {
      rows.add(row!)
      ids.add(mutation.id)
    }
  }
  return free
}

/** Whether a value, at any depth (the people of a split), is one of these ids. */
function names(value: unknown, ids: ReadonlySet<string>): boolean {
  if (typeof value === 'string') {
    return ids.has(value)
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).some((inner) => names(inner, ids))
  )
}
