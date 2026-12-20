import { test } from '@japa/runner'
import { addCounts } from '#services/purge/purge_counts'

test.group('Purge counts', () => {
  test('two passes over the same kind add up name by name, at any depth', ({ assert }) => {
    assert.deepEqual(
      addCounts(
        { rows: 2, tables: { events: 1, stops: 3 } },
        { tables: { events: 4, documents: 5 }, failed: 1 }
      ),
      { rows: 2, tables: { events: 5, stops: 3, documents: 5 }, failed: 1 }
    )
  })
})
