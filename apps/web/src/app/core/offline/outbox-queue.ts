import { outboxMutation } from './mutation'
import type { OutboxRecord } from './records'

/** Attempts without an answer after which an entry stops holding its trip: it is the entry, not the network. */
export const HOLD_ATTEMPTS = 5

/**
 * How long an entry may stay `syncing`. A request gives up after ten
 * seconds, so past this the tab that sent it was killed, or sleeps.
 */
export const SEND_LEASE_MS = 60_000

/**
 * When an entry being sent may be taken back and sent again (ISO), by any
 * tab. An earlier version notes no time: at once. Sending twice is safe, as
 * the server applies a mutation id once and answers `duplicate` to the rest.
 */
export function leaseEnd(entry: OutboxRecord): string {
  return entry.sentAt
    ? new Date(Date.parse(entry.sentAt) + SEND_LEASE_MS).toISOString()
    : entry.createdAt
}

/** Whether an entry being sent is past its lease at `now` (or left in the future: the clock was set back). */
export function isAbandoned(entry: OutboxRecord, now: number): boolean {
  return Date.parse(leaseEnd(entry)) <= now || Date.parse(entry.sentAt ?? entry.createdAt) > now
}

/** An entry that never gets an answer (the server fails on it): the rest goes before it. */
export function isStuck(entry: OutboxRecord): boolean {
  return entry.attempts >= HOLD_ATTEMPTS
}

/**
 * The pending entries nothing else holds back, oldest first, out of those
 * `pending` and `syncing`. One being sent, by this tab or another, holds its
 * row and what names it until it is answered: the deletion of a row must not
 * overtake its creation, nor the other way round. An entry that
 * got no answer holds the newer ones of its trip, so a leg never travels
 * before its event. A stuck one holds only what depends on it: changes of
 * the same row, changes that name it (a leg its event, a seat its leg) and
 * what depends on those in turn. Pure.
 */
export function freeEntries(entries: readonly OutboxRecord[]): OutboxRecord[] {
  const trips = new Set<string>()
  const rows = new Set<string>()
  const ids = new Set<string>()
  const free: OutboxRecord[] = []
  for (const mutation of entries.filter(isSyncing).map(outboxMutation)) {
    if (mutation) {
      rows.add(`${mutation.entity}:${mutation.id}`)
      ids.add(mutation.id)
    }
  }
  for (const entry of entries) {
    if (isSyncing(entry)) {
      continue
    }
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

function isSyncing(entry: OutboxRecord): boolean {
  return entry.state === 'syncing'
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
