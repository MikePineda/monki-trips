/** What the outbox still holds for a row: a change on its way, or one the server refused. */
type SyncState = 'pending' | 'failed'

interface EventRow {
  id: string
  syncState?: SyncState
}

interface LegRow {
  id: string
  eventId: string
  syncState?: SyncState
}

interface SeatRow {
  segmentId: string
  syncState?: SyncState
}

/**
 * The events with the state a person looks for on them: their own row's
 * and that of their legs and of the seats on those legs, since nobody
 * looks for a leg. Refused wins over pending; an event whose state does
 * not change is returned as it came. Pure.
 */
export function eventsWithSyncState<E extends EventRow>(
  events: readonly E[],
  legs: readonly LegRow[],
  seats: readonly SeatRow[]
): E[] {
  const eventOfLeg = new Map(legs.map((leg) => [leg.id, leg.eventId]))
  const states = new Map<string, SyncState>()
  const add = (eventId: string | undefined, state: SyncState | undefined) => {
    if (eventId && state && states.get(eventId) !== 'failed') {
      states.set(eventId, state)
    }
  }
  for (const event of events) add(event.id, event.syncState)
  for (const leg of legs) add(leg.eventId, leg.syncState)
  for (const seat of seats) add(eventOfLeg.get(seat.segmentId), seat.syncState)
  return events.map((event) => {
    const syncState = states.get(event.id)
    return syncState === event.syncState ? event : { ...event, syncState }
  })
}
