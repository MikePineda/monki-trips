import { eventsWithSyncState } from './events-with-sync-state'

type State = 'pending' | 'failed' | undefined

const event = (id: string, syncState?: State) => ({ id, title: `Event ${id}`, syncState })
const leg = (id: string, eventId: string, syncState?: State) => ({ id, eventId, syncState })
const seat = (segmentId: string, syncState?: State) => ({ segmentId, syncState })

describe('eventsWithSyncState', () => {
  const states = (...args: Parameters<typeof eventsWithSyncState>) =>
    eventsWithSyncState(...args).map((row) => row.syncState)

  it('an event with everything settled has no state, and the row is the same one', () => {
    const row = event('e1')

    expect(eventsWithSyncState([row], [leg('g1', 'e1')], [seat('g1')])[0]).toBe(row)
  })

  it('an event is refused when its own row, one of its legs or one of their seats is', () => {
    expect(states([event('e1', 'failed')], [], [])).toEqual(['failed'])
    expect(states([event('e1')], [leg('g1', 'e1'), leg('g2', 'e1', 'failed')], [])).toEqual([
      'failed',
    ])
    expect(states([event('e1')], [leg('g1', 'e1')], [seat('g1', 'failed')])).toEqual(['failed'])
  })

  it('a pending leg or seat makes the event pending', () => {
    expect(states([event('e1')], [leg('g1', 'e1', 'pending')], [])).toEqual(['pending'])
    expect(states([event('e1')], [leg('g1', 'e1')], [seat('g1', 'pending')])).toEqual(['pending'])
  })

  it('refused wins over pending, whichever row says it', () => {
    expect(states([event('e1', 'pending')], [leg('g1', 'e1')], [seat('g1', 'failed')])).toEqual([
      'failed',
    ])
    expect(states([event('e1', 'failed')], [leg('g1', 'e1', 'pending')], [])).toEqual(['failed'])
  })

  it('the legs and seats of another event say nothing about this one', () => {
    const rows = [event('e1'), event('e2')]

    expect(states(rows, [leg('g2', 'e2')], [seat('g2', 'failed'), seat('gone', 'failed')])).toEqual(
      [undefined, 'failed']
    )
  })
})
