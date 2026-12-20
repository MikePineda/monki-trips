import { test } from '@japa/runner'
import { decodeActivityCursor, encodeActivityCursor } from '#domain/activity_cursor'

test.group('Activity cursor', () => {
  test('round-trips the id of the last line served, beyond the safe integer range', ({
    assert,
  }) => {
    for (const id of ['1', '50', '9223372036854775807']) {
      assert.equal(decodeActivityCursor(encodeActivityCursor(id)), id)
    }
  })

  test('is opaque: the text does not read as the id', ({ assert }) => {
    assert.notInclude(encodeActivityCursor('1234'), '1234')
  })

  test('refuses anything the feed did not issue: {$self}')
    .with([
      '',
      '50',
      'not-a-cursor',
      Buffer.from('activity:').toString('base64url'),
      Buffer.from('activity:0').toString('base64url'),
      Buffer.from('activity:-5').toString('base64url'),
      Buffer.from('activity:1 or 1=1').toString('base64url'),
      Buffer.from('other:50').toString('base64url'),
      // One past the largest bigint: Postgres could not cast it.
      Buffer.from('activity:9223372036854775808').toString('base64url'),
      `${encodeActivityCursor('50')}=`,
    ])
    .run(({ assert }, value) => {
      assert.isNull(decodeActivityCursor(value))
    })
})
