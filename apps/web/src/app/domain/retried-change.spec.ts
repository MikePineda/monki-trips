import { retriedChange } from './retried-change'

const REFUSED = {
  changes: { title: 'Night walk', startsLocal: '2027-03-28T02:30' },
  changedAt: '2026-11-07T10:00:00.000Z',
}
const LATER = '2026-11-07T11:00:00.000Z'
const LATEST = '2026-11-07T12:00:00.000Z'

describe('retriedChange', () => {
  it('values the person did not touch keep the original intent, its time included', () => {
    const later = [{ changes: { notes: 'unrelated' }, changedAt: LATER }]

    expect(retriedChange(REFUSED, [])).toEqual(REFUSED)
    expect(retriedChange(REFUSED, later)).toEqual(REFUSED)
  })

  it('a value fixed since goes as fixed, without making the untouched ones look newer', () => {
    const later = [{ changes: { startsLocal: '2027-03-28T03:30' }, changedAt: LATER }]

    expect(retriedChange(REFUSED, later)).toEqual({
      changes: { title: 'Night walk', startsLocal: '2027-03-28T03:30' },
      changedAt: REFUSED.changedAt,
    })
  })

  it('with every value fixed since it takes the time of the oldest fix', () => {
    const later = [
      { changes: { title: 'Dawn walk' }, changedAt: LATER },
      { changes: { startsLocal: '2027-03-28T03:30' }, changedAt: LATEST },
    ]

    expect(retriedChange(REFUSED, later).changedAt).toBe(LATER)
  })

  it('the last fix of a value is the one that goes', () => {
    const later = [
      { changes: { title: 'Dawn walk' }, changedAt: LATER },
      { changes: { title: 'Noon walk' }, changedAt: LATEST },
    ]

    expect(retriedChange(REFUSED, later).changes['title']).toBe('Noon walk')
  })

  it('a value cleared since is sent as null', () => {
    const later = [{ changes: { startsLocal: null }, changedAt: LATER }]

    expect(retriedChange(REFUSED, later).changes).toEqual({
      title: 'Night walk',
      startsLocal: null,
    })
  })

  it('never adds a field the refused change did not carry', () => {
    const later = [{ changes: { title: 'Dawn walk', notes: 'Bring water' }, changedAt: LATER }]

    expect(Object.keys(retriedChange(REFUSED, later).changes)).toEqual(['title', 'startsLocal'])
  })

  it('a change without fields stays as it was', () => {
    const empty = { changes: {}, changedAt: REFUSED.changedAt }

    expect(retriedChange(empty, [{ changes: { title: 'x' }, changedAt: LATER }])).toEqual(empty)
  })
})
