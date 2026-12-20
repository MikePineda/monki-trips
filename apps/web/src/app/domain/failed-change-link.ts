import type { SyncPushEntity } from '@monkitrips/shared'

/** The row a refused change is about, with the ids its screen needs. */
export interface FailedChangeTarget {
  tripId: string
  entity: SyncPushEntity
  id: string
  /** The event of a leg, or of a seat's leg. */
  eventId?: string | null
  /** Set on a task of the pre-trip checklist. */
  templateItemKey?: string | null
}

/**
 * The screen nearest to a row (router commands): its own sheet for events
 * and documents, the list that shows it for everything else. Pure.
 */
export function failedChangeLink(target: FailedChangeTarget): string[] {
  const trip = ['/t', target.tripId]
  switch (target.entity) {
    case 'trip':
    case 'stop':
      return [...trip, 'summary']
    case 'traveller':
      return [...trip, 'more', 'members']
    case 'event':
      return [...trip, 'plan', 'e', target.id]
    case 'segment':
    case 'seat':
      return target.eventId ? [...trip, 'plan', 'e', target.eventId] : [...trip, 'plan']
    case 'document':
      return [...trip, 'docs', target.id]
    case 'task':
      return [...trip, 'more', target.templateItemKey ? 'checklist' : 'tasks']
    case 'emergency':
      return [...trip, 'more', 'emergency']
    case 'expense':
    case 'expense_share':
    case 'budget_category':
      return [...trip, 'money']
  }
}
