import { inject } from '@adonisjs/core'
import type { HttpContext } from '@adonisjs/core/http'
import type { ApiEnvelope, TripActivityEntry, TripActivityMetadata } from '@monkitrips/shared'
import { TripActivityFeed } from '#services/trip_activity_feed'
import { tripActivityQueryValidator } from '#validators/trip_activity'

/**
 * `GET /trips/:tripId/activity?cursor=`: who changed what in the trip,
 * newest first, for its members. Field names only, never values.
 */
@inject()
export default class TripActivityController {
  constructor(private readonly feed: TripActivityFeed) {}

  async index(
    ctx: HttpContext
  ): Promise<Required<ApiEnvelope<TripActivityEntry[], TripActivityMetadata>>> {
    const { cursor } = await tripActivityQueryValidator.validate(ctx.request.qs(), {
      meta: undefined,
      messagesProvider: ctx.i18n.createMessagesProvider(),
    })
    const { entries, nextCursor } = await this.feed.page(ctx.trip.id, cursor)
    return { data: entries, metadata: { nextCursor } }
  }
}
