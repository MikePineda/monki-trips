import { soleOwnedSharedTrips } from '#domain/account_deletion'

/** A due account and the trips it owns that do not go on their own date first. */
export interface DueAccount {
  id: string
  owned: { tripId: string; otherMemberIds: string[] }[]
}

/** Due accounts whose trips tie them together: they go at once or not at all. */
export interface AccountGroup {
  accounts: string[]
  /** Trips nobody outside the group uses. */
  soloTrips: string[]
}

/**
 * Which due accounts can go, and which trips go with them. A member who is
 * going too does not count as somebody who still uses the trip; one who is
 * due but has to stay does. So accounts are taken out until none of the
 * rest owns a trip with a live member who stays. Whoever is taken out is
 * `blocked`: the trip of other people is never touched.
 *
 * Two going accounts that share an owned trip land in one group: if one of
 * them is kept after all, the trip has a user again and the other stays.
 * Groups keep the order of `due` (by their first account).
 */
export function groupDueAccounts(due: DueAccount[]): {
  groups: AccountGroup[]
  blocked: string[]
} {
  const going = new Set(due.map((account) => account.id))
  const mustStay = (account: DueAccount) =>
    soleOwnedSharedTrips(
      account.owned.map(({ tripId, otherMemberIds }) => ({
        tripId,
        role: 'owner',
        otherMemberCount: otherMemberIds.filter((id) => !going.has(id)).length,
      }))
    ).length > 0
  for (let changed = true; changed;) {
    changed = false
    for (const account of due) {
      if (going.has(account.id) && mustStay(account)) {
        going.delete(account.id)
        changed = true
      }
    }
  }

  // Union-find: every going account leads to the one account that names its group.
  const leader = new Map([...going].map((id) => [id, id]))
  const leaderOf = (id: string): string => {
    const next = leader.get(id)!
    return next === id ? id : leaderOf(next)
  }
  const goingAccounts = due.filter((account) => going.has(account.id))
  for (const { id, owned } of goingAccounts) {
    for (const other of owned.flatMap((trip) => trip.otherMemberIds)) {
      leader.set(leaderOf(other), leaderOf(id))
    }
  }
  const groups = new Map<string, AccountGroup>()
  for (const { id, owned } of goingAccounts) {
    const key = leaderOf(id)
    const group = groups.get(key) ?? { accounts: [], soloTrips: [] }
    group.accounts.push(id)
    group.soloTrips.push(...owned.map((trip) => trip.tripId))
    groups.set(key, group)
  }
  return {
    groups: [...groups.values()],
    blocked: due.filter((account) => !going.has(account.id)).map((account) => account.id),
  }
}
