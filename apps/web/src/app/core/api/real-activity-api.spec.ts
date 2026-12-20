import { fakeActivityEntry } from '../../../testing/fake-activity-api'
import type { ApiClient } from './api'
import { ApiFailure } from './api-failure'
import { RealActivityApi } from './real-activity-api'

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

describe('RealActivityApi', () => {
  it('asks the first page without a cursor and reads the lines and the next cursor', async () => {
    const entry = fakeActivityEntry()
    const { requests, loader } = clientWith(() => ({
      data: [entry],
      metadata: { nextCursor: 'next-1' },
    }))

    const page = await new RealActivityApi(loader).page('trip-1', null)

    expect(requests).toEqual([
      { route: 'trips.activity', options: { params: { tripId: 'trip-1' }, query: {} } },
    ])
    expect(page).toEqual({ entries: [entry], nextCursor: 'next-1' })
  })

  it('follows the cursor, and the last page has none', async () => {
    const { requests, loader } = clientWith(() => ({ data: [], metadata: { nextCursor: null } }))

    const page = await new RealActivityApi(loader).page('trip-1', 'next-1')

    expect(requests[0]?.options).toEqual({
      params: { tripId: 'trip-1' },
      query: { cursor: 'next-1' },
    })
    expect(page).toEqual({ entries: [], nextCursor: null })
  })

  it('a server from before the route fails with the code the screen explains', async () => {
    const { loader } = clientWith(() => {
      throw {
        kind: 'http',
        status: 404,
        response: { message: 'Route not found', code: 'E_ROUTE_NOT_FOUND' },
      }
    })

    const failure = await new RealActivityApi(loader)
      .page('trip-1', null)
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ApiFailure)
    expect((failure as ApiFailure).code).toBe('E_ROUTE_NOT_FOUND')
  })

  it('no answer at all is a network failure', async () => {
    const { loader } = clientWith(() => {
      throw new TypeError('Failed to fetch')
    })

    const failure = await new RealActivityApi(loader)
      .page('trip-1', null)
      .catch((error: unknown) => error)

    expect((failure as ApiFailure).kind).toBe('network')
  })
})
