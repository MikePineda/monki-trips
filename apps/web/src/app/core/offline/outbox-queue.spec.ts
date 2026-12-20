import type { OutboxMutation } from './mutation'
import { HOLD_ATTEMPTS, SEND_LEASE_MS, freeEntries, isAbandoned, leaseEnd } from './outbox-queue'
import type { OutboxRecord } from './records'

function entry(
  id: string,
  mutation: Pick<OutboxMutation, 'entity' | 'id' | 'changes'>,
  attempts = 0,
  tripId = 't1'
): OutboxRecord {
  return {
    id,
    tripId,
    kind: `${mutation.entity}.upsert`,
    payload: { op: 'upsert', changedAt: '2026-11-07T12:00:00.000Z', ...mutation },
    state: 'pending',
    attempts,
    createdAt: '2026-11-07T12:00:00.000Z',
    nextAttemptAt: null,
    error: null,
  }
}
const free = (...entries: OutboxRecord[]) => freeEntries(entries).map(({ id }) => id)

describe('freeEntries', () => {
  const tour = entry('tour', { entity: 'event', id: 'e2', changes: { title: 'Tour' } })

  it('an entry without an answer holds its whole trip, and no other, until it has failed too often', () => {
    const flight = (attempts: number) =>
      entry('flight', { entity: 'event', id: 'e1', changes: { title: 'Flight' } }, attempts)
    const elsewhere = { ...tour, id: 'elsewhere', tripId: 't2' }

    expect(free(flight(HOLD_ATTEMPTS - 1), tour, elsewhere)).toEqual(['flight', 'elsewhere'])
    expect(free(flight(HOLD_ATTEMPTS), tour, elsewhere)).toEqual(['flight', 'tour', 'elsewhere'])
  })

  it('after that it still holds what names it, at any depth, and what depends on that', () => {
    const person = entry('person', { entity: 'traveller', id: 'v1', changes: {} }, HOLD_ATTEMPTS)
    const shares = [{ id: 's1', travellerId: 'v1', shareMinor: 100 }]
    const expense = entry('expense', { entity: 'expense', id: 'x1', changes: { shares } })
    const edit = entry('edit', { entity: 'expense', id: 'x1', changes: { amountMinor: 100 } })

    expect(free(person, expense, edit, tour)).toEqual(['person', 'tour'])
  })

  it('a trip and its emergency information share an id, not their turn', () => {
    const trip = entry('trip', { entity: 'trip', id: 't1', changes: { name: 'x' } }, HOLD_ATTEMPTS)
    const notes = entry('notes', { entity: 'emergency', id: 't1', changes: { notes: 'x' } })

    expect(free(trip, notes)).toEqual(['trip', 'notes'])
  })

  it('a change being sent is never free itself, and holds its row and what names it, whatever the order', () => {
    const syncing = { state: 'syncing' } as const
    const older = entry('older', { entity: 'event', id: 'e1', changes: { title: 'Older' } })
    const flight = {
      ...entry('flight', { entity: 'event', id: 'e1', changes: { title: 'Flight' } }),
      ...syncing,
    }
    const leg = entry('leg', { entity: 'segment', id: 'g1', changes: { eventId: 'e1' } })
    const seat = entry('seat', { entity: 'seat', id: 's1', changes: { segmentId: 'g1' } })

    expect(free(older, flight, leg, seat, tour)).toEqual(['tour'])
  })
})

describe('leaseEnd', () => {
  const sending = entry('sending', { entity: 'event', id: 'e1', changes: {} })

  it('a change being sent is taken for abandoned a while after it left', () => {
    const sentAt = '2026-11-07T12:00:00.000Z'

    expect(Date.parse(leaseEnd({ ...sending, sentAt })) - Date.parse(sentAt)).toBe(SEND_LEASE_MS)
  })

  it('one an earlier version was sending says no time: its lease is over', () => {
    expect(leaseEnd(sending)).toBe(sending.createdAt)
  })

  it('a clock set back since it left does not keep it for longer', () => {
    const sentAt = '2026-11-07T12:00:00.000Z'
    const at = (ms: number) => isAbandoned({ ...sending, sentAt }, Date.parse(sentAt) + ms)

    expect([-1, 0, SEND_LEASE_MS - 1, SEND_LEASE_MS].map(at)).toEqual([true, false, false, true])
  })
})
