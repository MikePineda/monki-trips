/**
 * What a retry sends for a change the server refused: the values the
 * device shows NOW for the fields that change carried, so "open, fix,
 * retry" sends the fix. Pure.
 *
 * Untouched values keep the original intent (`changedAt` included, so a
 * newer change by someone else still wins). A value that moved since is a
 * new change, made at `editedAt`.
 */
export interface FieldChanges {
  changes: Record<string, unknown>
  /** ISO instant. */
  changedAt: string
}

/**
 * `current` holds the device's value of each field it knows, under the same
 * names as `refused.changes`; a field it lacks keeps the refused value.
 */
export function retriedChange(
  refused: FieldChanges,
  current: Readonly<Record<string, unknown>>,
  editedAt: string
): FieldChanges {
  const changes: Record<string, unknown> = {}
  let edited = false
  for (const [field, value] of Object.entries(refused.changes)) {
    const now = current[field]
    changes[field] = now === undefined ? value : now
    edited ||= !sameValue(changes[field], value)
  }
  return { changes, changedAt: edited ? editedAt : refused.changedAt }
}

/** Wire values are JSON: equal when they serialise alike. */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
