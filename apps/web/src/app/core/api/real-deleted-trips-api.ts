import type { DeletedTrip } from '@monkitrips/shared'
import type { ApiClientLoader } from './api'
import { apiCall } from './api-failure'
import type { DeletedTripsApi } from './deleted-trips-api'

/** `DeletedTripsApi` over the typed client. */
export class RealDeletedTripsApi implements DeletedTripsApi {
  constructor(private readonly client: ApiClientLoader) {}

  async list(): Promise<DeletedTrip[]> {
    const api = await this.client()
    const { data } = await apiCall(() => api.request('trips.deleted', {}))
    return data
  }

  async restore(tripId: string): Promise<void> {
    const api = await this.client()
    await apiCall(() => api.request('trips.restore', { params: { tripId } }))
  }
}
