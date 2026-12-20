import { failedChangeName } from './failed-change-name'

describe('failedChangeName', () => {
  it('a row is called by its title or name', () => {
    expect(failedChangeName('event', { title: 'Harbour walk' })).toEqual({ text: 'Harbour walk' })
    expect(failedChangeName('task', { title: 'Pack' })).toEqual({ text: 'Pack' })
    expect(failedChangeName('document', { title: 'Entry pass' })).toEqual({ text: 'Entry pass' })
    expect(failedChangeName('stop', { name: 'Port Vellmar' })).toEqual({ text: 'Port Vellmar' })
    expect(failedChangeName('trip', { name: 'Demo loop' })).toEqual({ text: 'Demo loop' })
    expect(failedChangeName('traveller', { displayName: 'Traveller B' })).toEqual({
      text: 'Traveller B',
    })
  })

  it('an expense without a description is called by its amount', () => {
    const expense = { amountMinor: 1250, currency: 'EUR', description: null }

    expect(failedChangeName('expense', expense)).toEqual({ amountMinor: 1250, currency: 'EUR' })
    expect(failedChangeName('expense', { ...expense, description: 'Lunch' })).toEqual({
      text: 'Lunch',
    })
  })

  it('a default budget category gives its key to translate, a custom one its name', () => {
    expect(failedChangeName('budget_category', { key: 'food', name: null })).toEqual({
      categoryKey: 'food',
    })
    expect(failedChangeName('budget_category', { key: null, name: 'Gifts' })).toEqual({
      text: 'Gifts',
    })
  })

  it('a leg is called by its number, else by its two ends', () => {
    expect(failedChangeName('segment', { carrier: 'XA', number: '12' })).toEqual({ text: 'XA 12' })
    expect(
      failedChangeName('segment', { originCode: 'PVL', destCode: null, destName: 'Hill Town' })
    ).toEqual({ text: 'PVL → Hill Town' })
  })

  it('a row that is not on the device, or has no name, has none', () => {
    expect(failedChangeName('event', undefined)).toBeNull()
    expect(failedChangeName('event', { title: '  ' })).toBeNull()
    expect(failedChangeName('emergency', { content: {} })).toBeNull()
    expect(failedChangeName('seat', { seat: null })).toBeNull()
  })
})
