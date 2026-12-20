import { blankEvent } from '../../../testing/fake-trip-content'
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
