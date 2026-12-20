const WHOLE_MINUTE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):00$/

/**
 * Whether two values of one wire field say the same: JSON by content, an
 * absent value like an empty one, and a local time with or without its
 * seconds (the server answers them, the device does not write them). Pure.
 */
export function sameWireValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b))
}

function plain(value: unknown): unknown {
  return typeof value === 'string' ? value.replace(WHOLE_MINUTE, '$1') : (value ?? null)
}
