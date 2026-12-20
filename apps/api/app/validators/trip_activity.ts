import vine from '@vinejs/vine'
import { decodeActivityCursor } from '#domain/activity_cursor'

/** A cursor `GET /trips/:tripId/activity` issued (`metadata.nextCursor`). */
const activityCursor = vine.createRule(
  (value, _options, field) => {
    if (typeof value !== 'string') return
    if (decodeActivityCursor(value) === null) {
      field.report('{{ field }} must be one this feed returned', 'cursor', field)
    }
  },
  { name: 'cursor' }
)

/** Query of `GET /trips/:tripId/activity`. */
export const tripActivityQueryValidator = vine.compile(
  vine.object({ cursor: vine.string().maxLength(100).use(activityCursor()).optional() })
)
