import { sameWireValue } from './same-wire-value'

describe('sameWireValue', () => {
  it('compares lists and objects by content', () => {
    expect(sameWireValue(['print'], ['print'])).toBe(true)
    expect(sameWireValue(['print'], [])).toBe(false)
  })

  it('a value the device does not hold reads like an empty one', () => {
    expect(sameWireValue(undefined, null)).toBe(true)
    expect(sameWireValue(null, 0)).toBe(false)
    expect(sameWireValue(null, '')).toBe(false)
  })

  it('a local time is the same with or without its seconds', () => {
    expect(sameWireValue('2027-03-27T21:00', '2027-03-27T21:00:00')).toBe(true)
    expect(sameWireValue('2027-03-27T21:00', '2027-03-27T21:30:00')).toBe(false)
  })
})
