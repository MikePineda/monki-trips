import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import { Clock } from '#services/clock'
import { AccountPurge } from '#services/purge/account_purge'
import { ExpiredRows } from '#services/purge/expired_rows'
import { purgeFailure } from '#services/purge/purge_failure'
import { PurgeRun } from '#services/purge/purge_run'
import { PurgeSwitch } from '#services/purge/purge_switch'
import { TombstonePurge } from '#services/purge/tombstone_purge'
import { TripPurge } from '#services/purge/trip_purge'
import type { ScheduledJob } from '#services/scheduler/scheduled_job'

/** One kind of data: how to count what is due and how to delete it. Both answer counts only. */
interface PurgeStep {
  kind: string
  count: (now: Date) => Promise<object>
  purge: (run: PurgeRun) => Promise<object>
}

/**
 * Once a day: deletes for good what the app promised to delete, or, unless
 * `DATA_PURGE=on`, only logs how much is due. The log holds counts, never
 * an id, a name or a storage key. A step that fails does not stop the
 * others; the run then ends as `failed` in `scheduler_runs` and the next
 * day tries again.
 */
@inject()
export class DataPurgeJob implements ScheduledJob {
  readonly name = 'data:purge'
  readonly interval = 'day' as const
  private readonly steps: PurgeStep[]

  constructor(
    private readonly logger: Logger,
    private readonly purgeSwitch: PurgeSwitch,
    private readonly clock: Clock,
    trips: TripPurge,
    accounts: AccountPurge,
    tombstones: TombstonePurge,
    expired: ExpiredRows
  ) {
    this.steps = [
      {
        kind: 'trips',
        count: (now) => trips.count(now),
        purge: (run) => trips.purge(run),
      },
      {
        kind: 'accounts',
        count: (now) => accounts.count(now),
        purge: (run) => accounts.purge(run),
      },
      {
        kind: 'tombstones',
        count: (now) => tombstones.count(now),
        purge: (run) => tombstones.purge(run),
      },
      ...(['sync_mutations', 'user_tokens'] as const).map((table) => ({
        kind: table,
        count: async (now: Date) => ({ rows: await expired.count(table, now) }),
        purge: async (run: PurgeRun) => ({ rows: await expired.purge(table, run) }),
      })),
    ]
  }

  async run(now: Date, run = new PurgeRun(now, this.clock)): Promise<void> {
    const { mode } = this.purgeSwitch
    const counts: Record<string, object> = {}
    const failedSteps: string[] = []
    for (const step of this.steps) {
      try {
        counts[step.kind] = await (mode === 'on' ? step.purge(run) : step.count(now))
      } catch (error) {
        failedSteps.push(step.kind)
        this.logger.error(
          { job: this.name, kind: step.kind, failure: purgeFailure(error) },
          'a purge step failed'
        )
      }
    }
    this.logger.info(
      { job: this.name, mode, counts },
      mode === 'on' ? 'data purged' : 'data due to be purged (nothing was deleted)'
    )
    if (failedSteps.length > 0) {
      throw new Error(`data:purge failed for: ${failedSteps.join(', ')}`)
    }
  }
}
