import { retriedChange } from './retried-change'

const REFUSED = {
  changes: { title: 'Night walk', startsLocal: '2027-03-28T02:30' },
  changedAt: '2026-11-07T10:00:00.000Z',
}
const NOW = '2026-11-07T12:00:00.000Z'

describe('retriedChange', () => {
  it('values the person did not touch keep the original intent, its time included', () => {
    const current = { title: 'Night walk', startsLocal: '2027-03-28T02:30', notes: 'unrelated' }

    expect(retriedChange(REFUSED, current, NOW)).toEqual(REFUSED)
  })

  it('a value fixed on the device is sent as it is now, with a fresh time', () => {
    const current = { title: 'Night walk', startsLocal: '2027-03-28T03:30' }

    expect(retriedChange(REFUSED, current, NOW)).toEqual({
      changes: { title: 'Night walk', startsLocal: '2027-03-28T03:30' },
      changedAt: NOW,
    })
  })

  it('a value cleared on the device is sent as null', () => {
    expect(retriedChange(REFUSED, { startsLocal: null }, NOW).changes).toEqual({
      title: 'Night walk',
      startsLocal: null,
    })
  })

  it('never adds a field the refused change did not carry', () => {
    const current = { title: 'Dawn walk', notes: 'Bring water' }

    expect(Object.keys(retriedChange(REFUSED, current, NOW).changes)).toEqual([
      'title',
      'startsLocal',
    ])
  })

  it('with nothing known on the device the refused values go again', () => {
    expect(retriedChange(REFUSED, {}, NOW)).toEqual(REFUSED)
  })

  it('lists compare by content, not by identity', () => {
    const refused = { changes: { tags: ['print'] }, changedAt: REFUSED.changedAt }

    expect(retriedChange(refused, { tags: ['print'] }, NOW).changedAt).toBe(REFUSED.changedAt)
    expect(retriedChange(refused, { tags: [] }, NOW).changedAt).toBe(NOW)
  })
})
