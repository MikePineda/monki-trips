import type { SyncPushEntity } from '@monkitrips/shared'

/** How the "Pending" sheet names a row: its own words, an amount, or a default category to translate. */
export type FailedChangeName =
  { text: string } | { amountMinor: number; currency: string } | { categoryKey: string }

type Row = Readonly<Record<string, unknown>>

/** The field that names a row of each entity. */
const NAME_FIELD: Partial<Record<SyncPushEntity, string>> = {
  trip: 'name',
  traveller: 'displayName',
  stop: 'name',
  event: 'title',
  document: 'title',
  task: 'title',
  budget_category: 'name',
  expense: 'description',
  seat: 'seat',
}

/**
 * What a person would call the row of a refused change: its title or name;
 * a leg its number, else its two ends; an expense without a description
 * its amount; a default budget category its key. Null when the row has
 * nothing to be called by (or is not on the device). Pure.
 */
export function failedChangeName(
  entity: SyncPushEntity,
  row: Row | undefined
): FailedChangeName | null {
  if (!row) {
    return null
  }
  const name = text(row[NAME_FIELD[entity] ?? ''])
  if (name) {
    return { text: name }
  }
  if (entity === 'segment') {
    return legName(row)
  }
  const categoryKey = text(row['key'])
  if (entity === 'budget_category' && categoryKey) {
    return { categoryKey }
  }
  const { amountMinor, currency } = row
  if (entity === 'expense' && typeof amountMinor === 'number' && typeof currency === 'string') {
    return { amountMinor, currency }
  }
  return null
}

function legName(row: Row): FailedChangeName | null {
  const flight = [text(row['carrier']), text(row['number'])].filter(Boolean).join(' ')
  if (flight) {
    return { text: flight }
  }
  const ends = [
    text(row['originCode']) ?? text(row['originName']),
    text(row['destCode']) ?? text(row['destName']),
  ].filter(Boolean)
  return ends.length > 0 ? { text: ends.join(' → ') } : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
