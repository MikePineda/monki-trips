import { telHref } from './tel-href'

describe('telHref', () => {
  it('keeps the digits and a leading plus', () => {
    expect(telHref('+1 555 0100')).toBe('tel:+15550100')
    expect(telHref('(02) 1234-5678')).toBe('tel:0212345678')
    expect(telHref('  112 ')).toBe('tel:112')
  })

  it('dials the number itself, never its extension, its trunk zero or a second number', () => {
    expect(telHref('+1 555 0100 ext. 12')).toBe('tel:+15550100')
    expect(telHref('+1 555 0100 extensión 12')).toBe('tel:+15550100')
    expect(telHref('+1 555 0100 x12')).toBe('tel:+15550100')
    expect(telHref('555 0100 #12')).toBe('tel:5550100')
    expect(telHref('+1 555 0100,12')).toBe('tel:+15550100')
    expect(telHref('+44 (0)20 5550 0100')).toBe('tel:+442055500100')
    expect(telHref('+1 555 0100 / +1 555 0101')).toBe('tel:+15550100')
  })

  it('has nothing to dial for an empty or wordy value', () => {
    expect(telHref('')).toBeNull()
    expect(telHref(null)).toBeNull()
    expect(telHref('ask reception')).toBeNull()
  })
})
