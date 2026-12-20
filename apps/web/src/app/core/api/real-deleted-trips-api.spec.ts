import { fakeDeletedTrip } from '../../../testing/fake-deleted-trips-api'
import type { ApiClient } from './api'
import { ApiFailure } from './api-failure'
import { RealDeletedTripsApi } from './real-deleted-trips-api'

function clientWith(answer: () => unknown) {
  const requests: { route: string; options: unknown }[] = []
  const client = {
    request: async (route: string, options: unknown) => {
      requests.push({ route, options })
      return answer()
    },
  }
  return { requests, loader: async () => client as unknown as ApiClient }
}

describe('RealDeletedTripsApi', () => {
  it('reads the deleted trips', async () => {
    const trip = fakeDeletedTrip()
    const { requests, loader } = clientWith(() => ({ data: [trip] }))

    expect(await new RealDeletedTripsApi(loader).list()).toEqual([trip])
    expect(requests).toEqual([{ route: 'trips.deleted', options: {} }])
  })

  it('restores one by its id', async () => {
    const { requests, loader } = clientWith(() => ({ data: {} }))

    await new RealDeletedTripsApi(loader).restore('trip-1')

    expect(requests).toEqual([
      { route: 'trips.restore', options: { params: { tripId: 'trip-1' } } },
    ])
  })

  it('no answer at all is a network failure', async () => {
    const { loader } = clientWith(() => {
      throw new TypeError('Failed to fetch')
    })

    const failure = await new RealDeletedTripsApi(loader)
      .restore('trip-1')
      .catch((error: unknown) => error)

    expect((failure as ApiFailure).kind).toBe('network')
  })
})
