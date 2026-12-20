import { test } from '@japa/runner'
import { groupDueAccounts, type DueAccount } from '#domain/account_groups'

/** An account that owns the given trips: `{ trip: [other members] }`. */
function account(id: string, trips: Record<string, string[]> = {}): DueAccount {
  return {
    id,
    owned: Object.entries(trips).map(([tripId, otherMemberIds]) => ({ tripId, otherMemberIds })),
  }
}

test.group('Account groups', () => {
  test('an account goes with the trips nobody else uses', ({ assert }) => {
    assert.deepEqual(groupDueAccounts([account('a', { one: [], two: [] }), account('b')]), {
      groups: [
        { accounts: ['a'], soloTrips: ['one', 'two'] },
        { accounts: ['b'], soloTrips: [] },
      ],
      blocked: [],
    })
  })

  test('an account that owns a trip somebody uses is blocked, with its solo trips', ({
    assert,
  }) => {
    assert.deepEqual(groupDueAccounts([account('a', { solo: [], shared: ['someone'] })]), {
      groups: [],
      blocked: ['a'],
    })
  })

  test('a member who goes too does not hold the trip back, and both go as one', ({ assert }) => {
    assert.deepEqual(
      groupDueAccounts([account('a', { shared: ['b'] }), account('x'), account('b')]),
      {
        groups: [
          { accounts: ['a', 'b'], soloTrips: ['shared'] },
          { accounts: ['x'], soloTrips: [] },
        ],
        blocked: [],
      }
    )
  })

  test('two accounts that own a trip with each other go as one', ({ assert }) => {
    const { groups, blocked } = groupDueAccounts([
      account('a', { one: ['b'] }),
      account('b', { two: ['a'] }),
    ])
    assert.deepEqual(groups, [{ accounts: ['a', 'b'], soloTrips: ['one', 'two'] }])
    assert.deepEqual(blocked, [])
  })

  test('a due member who has to stay still uses the trip, whatever the order', ({ assert }) => {
    const due = [
      account('a', { one: ['b'] }),
      account('b', { two: ['c'] }),
      account('c', { three: ['someone'] }),
      account('d', { four: [] }),
    ]
    for (const order of [due, [...due].reverse()]) {
      const { groups, blocked } = groupDueAccounts(order)
      assert.deepEqual(groups, [{ accounts: ['d'], soloTrips: ['four'] }])
      assert.sameMembers(blocked, ['a', 'b', 'c'])
    }
  })

  test('links chain: whoever shares a trip with one of the group belongs to it', ({ assert }) => {
    const { groups } = groupDueAccounts([
      account('c'),
      account('a', { one: ['b'] }),
      account('b', { two: ['c'] }),
    ])
    assert.lengthOf(groups, 1)
    assert.sameMembers(groups[0].accounts, ['a', 'b', 'c'])
    assert.sameMembers(groups[0].soloTrips, ['one', 'two'])
  })
})
