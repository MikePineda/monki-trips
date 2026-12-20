export interface FieldChanges {
  changes: Record<string, unknown>
  /** ISO instant. */
  changedAt: string
}

/**
 * What a retry sends for a change the server refused: its own values,
 * except the ones the person changed again since (`later`, the row's newer
 * changes still in the outbox, oldest first), which go as they are now, so
 * "open, fix, retry" sends the fix. Pure.
 *
 * It carries the time of its oldest value. A fix travels with its own time
 * in its own change, so an untouched value never looks newer than it is
 * and another member's edit made meanwhile still wins over it.
 */
export function retriedChange(refused: FieldChanges, later: readonly FieldChanges[]): FieldChanges {
  const changes: Record<string, unknown> = {}
  const times: string[] = []
  for (const [field, value] of Object.entries(refused.changes)) {
    const fix = later.filter((change) => field in change.changes).at(-1)
    changes[field] = fix ? fix.changes[field] : value
    times.push((fix ?? refused).changedAt)
  }
  return { changes, changedAt: times.sort()[0] ?? refused.changedAt }
}
