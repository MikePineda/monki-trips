import type { ActivityApi, ActivityPage } from './activity-api'
import type { ApiClientLoader } from './api'
import { apiCall } from './api-failure'

/**
 * `ActivityApi` over the typed client: `GET /trips/:tripId/activity?cursor=`.
 * A server from before the route answers 404 `E_ROUTE_NOT_FOUND`, which the
 * screen explains next to the lines the device saved.
 */
export class RealActivityApi implements ActivityApi {
  constructor(private readonly client: ApiClientLoader) {}

  async page(tripId: string, cursor: string | null): Promise<ActivityPage> {
    const api = await this.client()
    const { data, metadata } = await apiCall(() =>
      api.request('trips.activity', {
        params: { tripId },
        query: cursor === null ? {} : { cursor },
      })
    )
    return { entries: data, nextCursor: metadata.nextCursor }
  }
}
