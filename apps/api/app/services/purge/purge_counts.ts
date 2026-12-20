/** The numbers a purge step reports, by name; a name may hold further numbers. */
export interface PurgeCounts {
  [name: string]: number | PurgeCounts
}

/** Both counts as one: what two passes over the same kind of data add up to. */
export function addCounts(first: PurgeCounts, second: PurgeCounts): PurgeCounts {
  const total: PurgeCounts = { ...first }
  for (const [name, value] of Object.entries(second)) {
    const before = total[name]
    if (typeof value === 'number') {
      total[name] = (typeof before === 'number' ? before : 0) + value
    } else {
      total[name] = addCounts(typeof before === 'object' ? before : {}, value)
    }
  }
  return total
}
