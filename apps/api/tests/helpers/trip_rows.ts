import { randomUUID } from 'node:crypto'
import db from '@adonisjs/lucid/services/db'
import drive from '@adonisjs/drive/services/main'
import { documentStorageKey } from '#domain/document_files'

export interface TripRows {
  stops: string
  travellers: string
  budget_categories: string
  events: string
  event_segments: string
  documents: string
  segment_seats: string
  tasks: string
  expenses: string
  expense_shares: string
  phrase_cards: string
  /** Where the document's bytes are. */
  storageKey: string
}

/**
 * One row in every content table of a trip, each pointing at the others the
 * way real content does, and the document's bytes in the store. With
 * `deletedAt` all of them are tombstones of that instant.
 */
export async function makeTripRows(
  tripId: string,
  deletedAt: Date | null = null
): Promise<TripRows> {
  const insert = async (table: string, values: Record<string, unknown>): Promise<string> => {
    const id = randomUUID()
    await db.table(table).insert({ id, trip_id: tripId, deleted_at: deletedAt, ...values })
    return id
  }
  const stops = await insert('stops', { name: 'Harbour Town' })
  const travellers = await insert('travellers', { display_name: 'Guest', position: 5 })
  const categories = await insert('budget_categories', { name: 'Souvenirs' })
  const events = await insert('events', { kind: 'train', title: 'Night train', stop_id: stops })
  const segments = await insert('event_segments', {
    event_id: events,
    departs_local: '2027-01-21T08:00:00',
    departs_tz: 'UTC',
    departs_at: '2027-01-21T08:00:00Z',
    arrives_local: '2027-01-21T10:00:00',
    arrives_tz: 'UTC',
    arrives_at: '2027-01-21T10:00:00Z',
  })
  const { id: documents, key: storageKey } = await makeFile(tripId, deletedAt, {
    event_id: events,
  })
  const expenses = await insert('expenses', {
    amount_minor: 1000,
    currency: 'AUD',
    spent_on: '2027-01-21',
    event_id: events,
    category_id: categories,
    paid_by_traveller_id: travellers,
  })
  return {
    stops,
    travellers,
    budget_categories: categories,
    events,
    event_segments: segments,
    documents,
    segment_seats: await insert('segment_seats', {
      segment_id: segments,
      traveller_id: travellers,
      document_id: documents,
    }),
    tasks: await insert('tasks', {
      title: 'Print it',
      event_id: events,
      source_document_id: documents,
    }),
    expenses,
    expense_shares: await insert('expense_shares', {
      expense_id: expenses,
      traveller_id: travellers,
      share_minor: 1000,
    }),
    phrase_cards: await insert('phrase_cards', { language: 'th' }),
    storageKey,
  }
}

/** A `file` document and its bytes in the store. */
export async function makeFile(
  tripId: string,
  deletedAt: Date | null = null,
  values: Record<string, unknown> = {}
): Promise<{ id: string; key: string }> {
  const id = randomUUID()
  const key = documentStorageKey(tripId, id)
  await drive.use().put(key, 'synthetic bytes')
  await db.table('documents').insert({
    id,
    trip_id: tripId,
    kind: 'file',
    title: 'Rail voucher',
    storage_key: key,
    deleted_at: deletedAt,
    ...values,
  })
  return { id, key }
}
