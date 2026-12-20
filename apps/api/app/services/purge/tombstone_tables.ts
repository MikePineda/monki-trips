/** A foreign key column that points at a table. */
export interface Reference {
  table: string
  column: string
}

export interface TombstoneTable {
  table: string
  /** The primary key: `id`, or `trip_id` for one-row-per-trip tables. */
  idColumn: string
  /** Every foreign key of another synced table that points here. */
  referencedBy: Reference[]
}

/**
 * Every synced table below the trip, children before the rows they point
 * at, with who points at it. `data_purge.spec` compares this list with the
 * foreign keys Postgres has, so a new table or link cannot be forgotten.
 */
export const TOMBSTONE_TABLES: readonly TombstoneTable[] = [
  { table: 'segment_seats', idColumn: 'id', referencedBy: [] },
  {
    table: 'event_segments',
    idColumn: 'id',
    referencedBy: [{ table: 'segment_seats', column: 'segment_id' }],
  },
  { table: 'expense_shares', idColumn: 'id', referencedBy: [] },
  {
    table: 'expenses',
    idColumn: 'id',
    referencedBy: [{ table: 'expense_shares', column: 'expense_id' }],
  },
  { table: 'tasks', idColumn: 'id', referencedBy: [] },
  {
    table: 'documents',
    idColumn: 'id',
    referencedBy: [
      { table: 'segment_seats', column: 'document_id' },
      { table: 'tasks', column: 'source_document_id' },
    ],
  },
  {
    table: 'events',
    idColumn: 'id',
    referencedBy: [
      { table: 'event_segments', column: 'event_id' },
      { table: 'documents', column: 'event_id' },
      { table: 'tasks', column: 'event_id' },
      { table: 'expenses', column: 'event_id' },
    ],
  },
  { table: 'stops', idColumn: 'id', referencedBy: [{ table: 'events', column: 'stop_id' }] },
  {
    table: 'travellers',
    idColumn: 'id',
    referencedBy: [
      { table: 'segment_seats', column: 'traveller_id' },
      { table: 'expense_shares', column: 'traveller_id' },
      { table: 'expenses', column: 'paid_by_traveller_id' },
    ],
  },
  {
    table: 'budget_categories',
    idColumn: 'id',
    referencedBy: [{ table: 'expenses', column: 'category_id' }],
  },
  { table: 'trip_members', idColumn: 'id', referencedBy: [] },
  { table: 'emergency_info', idColumn: 'trip_id', referencedBy: [] },
  { table: 'phrase_cards', idColumn: 'id', referencedBy: [] },
]

/** The entry of a table; an unknown name is a programming error. */
export function tombstoneTable(name: string): TombstoneTable {
  const found = TOMBSTONE_TABLES.find((entry) => entry.table === name)
  if (!found) throw new Error(`tombstone purge: unknown table "${name}"`)
  return found
}
