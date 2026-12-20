import { SYNC_PUSH_ENTITIES } from '@monkitrips/shared'
import { failedChangeLink, type FailedChangeTarget } from './failed-change-link'

const path = (target: Partial<FailedChangeTarget> & Pick<FailedChangeTarget, 'entity'>) =>
  failedChangeLink({ tripId: 't1', id: 'row-1', ...target }).join('/')

describe('failedChangeLink', () => {
  it('an event and a document open their own sheet', () => {
    expect(path({ entity: 'event' })).toBe('/t/t1/plan/e/row-1')
    expect(path({ entity: 'document' })).toBe('/t/t1/docs/row-1')
  })

  it('a leg and a seat open the event they belong to, the plan when it is unknown', () => {
    expect(path({ entity: 'segment', eventId: 'event-1' })).toBe('/t/t1/plan/e/event-1')
    expect(path({ entity: 'seat', eventId: 'event-1' })).toBe('/t/t1/plan/e/event-1')
    expect(path({ entity: 'seat', eventId: null })).toBe('/t/t1/plan')
  })

  it('a task opens the list it lives in', () => {
    expect(path({ entity: 'task' })).toBe('/t/t1/more/tasks')
    expect(path({ entity: 'task', templateItemKey: 'passport' })).toBe('/t/t1/more/checklist')
  })

  it('the rest open the screen that lists them', () => {
    expect(path({ entity: 'trip' })).toBe('/t/t1/summary')
    expect(path({ entity: 'stop' })).toBe('/t/t1/summary')
    expect(path({ entity: 'traveller' })).toBe('/t/t1/more/members')
    expect(path({ entity: 'emergency' })).toBe('/t/t1/more/emergency')
    expect(path({ entity: 'expense' })).toBe('/t/t1/money')
    expect(path({ entity: 'expense_share' })).toBe('/t/t1/money')
    expect(path({ entity: 'budget_category' })).toBe('/t/t1/money')
  })

  it('every entity a device pushes has a screen', () => {
    for (const entity of SYNC_PUSH_ENTITIES) {
      expect(path({ entity }), entity).toMatch(/^\/t\/t1\//)
    }
  })
})
