import { blankEvent } from '../../../testing/fake-trip-content'
import { expenseRecord } from '../../../testing/money-fixtures'
import { toEventRecord } from './event-record'
import type { EmergencyRecord, TaskRecord, TripRecord } from './records'
import { mergePendingRow } from './pending-merge'

const TASK: TaskRecord = {
  id: 'k1',
  tripId: 't1',
  eventId: null,
  title: 'Local title',
  titleKey: null,
  notes: null,
  dueOn: '2027-01-10',
  priority: 'high',
  doneAt: null,
  doneBy: null,
  origin: 'manual',
  sourceDocumentId: null,
  templateItemKey: null,
  updatedAt: '2026-11-07T12:00:00.000Z',
  syncState: 'pending',
}

describe('mergePendingRow', () => {
  it('takes the server row but keeps the fields still pending on the device', () => {
    const server: TaskRecord = {
      ...TASK,
      title: 'Server title',
      priority: 'low',
      syncState: undefined,
    }

    const merged = mergePendingRow('tasks', TASK, server, new Set(['priority']))

    expect(merged).toEqual({ ...server, priority: 'high', syncState: 'pending' })
  })

  it('emergency fields merge per key', () => {
    const local: EmergencyRecord = {
      id: 't1',
      tripId: 't1',
      content: {
        insurance: { provider: 'Mine', policyNumber: null, phone: null },
        notes: 'local notes',
      },
      schemaVersion: 1,
      updatedAt: 'x',
      syncState: 'pending',
    }
    const server: EmergencyRecord = {
      ...local,
      syncState: undefined,
      content: {
        insurance: { provider: 'Theirs', policyNumber: null, phone: null },
        medical: { notes: 'allergies' },
        notes: 'server notes',
      },
      updatedAt: 'y',
    }

    const merged = mergePendingRow('emergency', local, server, new Set(['notes']))

    expect(merged.content).toEqual({
      insurance: { provider: 'Theirs', policyNumber: null, phone: null },
      medical: { notes: 'allergies' },
      notes: 'local notes',
    })
    expect(merged.syncState).toBe('pending')
    expect(merged.updatedAt).toBe('y')
  })

  it('a row whose change was refused keeps its values and stays failed', () => {
    const server: TaskRecord = { ...TASK, title: 'Server title', notes: 'Server notes' }

    const merged = mergePendingRow('tasks', TASK, server, new Set(['title']), 'failed')

    expect(merged).toMatchObject({
      title: 'Local title',
      notes: 'Server notes',
      syncState: 'failed',
    })
  })

  it("a trip's pending dates survive, though the device names them differently", () => {
    const local: TripRecord = {
      id: 't1',
      name: 'Demo loop',
      startDate: '2027-01-21',
      endDate: '2027-01-24',
      baseCurrency: 'EUR',
      updatedAt: 'x',
    }
    const server = { ...local, name: 'Renamed', startDate: '2027-01-20', updatedAt: 'y' }

    expect(mergePendingRow('trips', local, server, new Set(['startsOn']))).toEqual({
      ...server,
      startDate: '2027-01-21',
      syncState: 'pending',
    })
  })

  it('a section cleared on the device stays cleared while that is pending', () => {
    const local: EmergencyRecord = {
      id: 't1',
      tripId: 't1',
      content: {},
      schemaVersion: 1,
      updatedAt: 'x',
    }
    const server = { ...local, content: { notes: 'server notes' } }

    expect(mergePendingRow('emergency', local, server, new Set(['notes'])).content).toEqual({})
  })

  describe('a derived value of an expense', () => {
    const server = expenseRecord({
      id: 'x1',
      amountMinor: 3500,
      currency: 'THB',
      fxRate: '0.026',
      fxSource: 'frankfurter',
      fxRateDate: '2027-01-16',
      baseAmountMinor: 91,
    })
    const noRate = { fxRate: null, fxSource: null, fxRateDate: null, baseAmountMinor: null }
    const fields = new Set(['amountMinor', 'fxRate', 'fxSource', 'fxRateDate'])

    it("is the server's when what it derives from is the server's too, the rate it attached included", () => {
      expect(mergePendingRow('expenses', { ...server, ...noRate }, server, fields)).toEqual({
        ...server,
        syncState: 'pending',
      })
    })

    it("stays the device's while the amount is another one", () => {
      const local = { ...server, ...noRate, amountMinor: 4000 }

      expect(mergePendingRow('expenses', local, server, fields)).toEqual({
        ...local,
        syncState: 'pending',
      })
    })

    it('a typed rate cleared on the device is a change, not an answer waiting', () => {
      const typed = { ...server, fxSource: 'manual' as const }

      expect(mergePendingRow('expenses', { ...server, ...noRate }, typed, fields)).toMatchObject(
        noRate
      )
    })
  })

  it('a kept local time brings the day the device derived from it', () => {
    const server = toEventRecord(
      blankEvent({
        startsLocal: '2027-01-21T09:00',
        startsAt: '2027-01-21T02:00:00.000Z',
        startsOn: '2027-01-21',
        startTz: 'Asia/Bangkok',
      })
    )
    const local = {
      ...server,
      startsLocal: '2027-01-22T09:00',
      startsAt: '2027-01-22T02:00:00.000Z',
      startsOn: '2027-01-22',
    }

    expect(mergePendingRow('events', local, server, new Set(['startsLocal']))).toEqual({
      ...local,
      syncState: 'pending',
    })
  })
})
