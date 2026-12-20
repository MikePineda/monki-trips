import type { SyncMutation, SyncMutationResult } from '@monkitrips/shared'
import type { ApiClient } from '../app/core/api/api'

/** A push a spec holds on its way: `sent` tells when it left, `release` lets it go on, `fail` loses it. */
export interface HeldPush {
  sent: Promise<void>
  release: () => void
  fail: (error: unknown) => void
}

/**
 * The server's side of a push: it applies a mutation once, never brings a
 * deleted row back, and answers `E_ROW_DELETED` to the deletion of a row it
 * has no trace of. A request may take its time to get there, and an answer
 * to come back.
 */
export class SlowSyncServer {
  readonly rows = new Map<string, 'live' | 'deleted'>()
  /** What was answered, in order. */
  readonly log: string[] = []
  /** The cursor of every pull; null reads everything. */
  readonly pulls: (string | null)[] = []
  /** Every mutation not applied yet is refused with this code while set. */
  refuseWith: string | null = null
  private readonly applied = new Set<string>()
  private readonly held: { where: 'request' | 'answer'; sent: () => void; go: Promise<void> }[] = []

  /** The next push not held yet travels until it is released: the server has not seen it. */
  slowNext(): HeldPush {
    return this.hold('request')
  }

  /** The server handles the next push at once; its answer travels until it is released. */
  slowAnswerNext(): HeldPush {
    return this.hold('answer')
  }

  readonly loader = async () =>
    ({
      request: async (
        route: string,
        options: { query?: { cursor?: string }; body: { mutations: SyncMutation[] } }
      ) => {
        if (route === 'sync.pull') {
          this.pulls.push(options.query?.cursor ?? null)
          return { data: { cursor: 'c', hasMore: false, changes: [] } }
        }
        const held = this.held.shift()
        if (held?.where === 'request') {
          held.sent()
          await held.go
        }
        const results = options.body.mutations.map((one) => this.answer(one))
        if (held?.where === 'answer') {
          held.sent()
          await held.go
        }
        return { data: { results } }
      },
    }) as unknown as ApiClient

  private hold(where: 'request' | 'answer'): HeldPush {
    let release!: () => void
    let fail!: (error: unknown) => void
    let left!: () => void
    const go = new Promise<void>((resolve, reject) => {
      release = resolve
      fail = reject
    })
    const sent = new Promise<void>((resolve) => (left = resolve))
    this.held.push({ where, sent: left, go })
    return { sent, release, fail }
  }

  private answer({ mutationId, op, id }: SyncMutation): SyncMutationResult {
    const row = this.rows.get(id)
    const refused = (code: string): SyncMutationResult => ({
      mutationId,
      status: 'rejected',
      error: { code, message: 'Refused' },
    })
    let result: SyncMutationResult = { mutationId, status: 'applied' }
    if (this.applied.has(mutationId)) {
      result = { mutationId, status: 'duplicate' }
    } else if (this.refuseWith) {
      result = refused(this.refuseWith)
    } else if (op === 'delete' ? row === undefined : row === 'deleted') {
      result = refused('E_ROW_DELETED')
    } else {
      this.applied.add(mutationId)
      this.rows.set(id, op === 'delete' ? 'deleted' : 'live')
    }
    this.log.push(`${op}:${result.status}`)
    return result
  }
}
