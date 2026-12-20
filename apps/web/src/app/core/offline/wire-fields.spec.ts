import type { EmergencyRecord, TripRecord } from './records'
import { expenseRecord } from '../../../testing/money-fixtures'
import { readWireField, writeWireFields } from './wire-fields'

const TRIP: TripRecord = {
  id: 't1',
  name: 'Demo loop',
  startDate: '2027-01-20',
  endDate: '2027-01-24',
  baseCurrency: 'EUR',
  role: 'owner',
  updatedAt: 'x',
}
const EMERGENCY: EmergencyRecord = {
  id: 't1',
  tripId: 't1',
  content: { notes: 'Call the desk' },
  schemaVersion: 1,
  updatedAt: 'x',
}

describe('wire fields of a device row', () => {
  it("a trip's dates read and write under their device names", () => {
    expect(readWireField('trips', TRIP, 'startsOn')).toBe('2027-01-20')
    expect(writeWireFields('trips', TRIP, { endsOn: '2027-01-30' })).toEqual({
      ...TRIP,
      endDate: '2027-01-30',
    })
  })

  it('an emergency section reads from the content, null when it is empty, and null clears it', () => {
    expect(readWireField('emergency', EMERGENCY, 'notes')).toBe('Call the desk')
    expect(readWireField('emergency', EMERGENCY, 'insurance')).toBeNull()
    expect(writeWireFields('emergency', EMERGENCY, { notes: null }).content).toEqual({})
  })

  it('any other field keeps its name, and shares never land on the expense row', () => {
    const expense = expenseRecord({ id: 'x1', amountMinor: 1250 })

    expect(readWireField('expenses', expense, 'amountMinor')).toBe(1250)
    expect(readWireField('expenses', expense, 'shares')).toBeUndefined()
    expect(writeWireFields('expenses', expense, { amountMinor: 900, shares: [] })).toEqual({
      ...expense,
      amountMinor: 900,
    })
  })
})
