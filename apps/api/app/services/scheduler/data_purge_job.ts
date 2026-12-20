import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import { Clock } from '#services/clock'
import { AccountPurge } from '#services/purge/account_purge'
import { ExpiredRows } from '#services/purge/expired_rows'
import { addCounts, type PurgeCounts } from '#services/purge/purge_counts'
import { purgeFailure } from '#services/purge/purge_failure'
import { PurgePlanner, type PurgePlan } from '#services/purge/purge_plan'
import { PurgeRun } from '#services/purge/purge_run'
import { PurgeSwitch } from '#services/purge/purge_switch'
import { TombstonePurge } from '#services/purge/tombstone_purge'
import { TripPurge } from '#services/purge/trip_purge'
import type { ScheduledJob } from '#services/scheduler/scheduled_job'

/** One pass over one kind of data. Both modes answer counts only. */
interface PurgeStep {
  kind: string
  /** What every pass over this kind would delete; the second pass of a kind has none. */
  count?: (now: Date, plan: PurgePlan) => Promise<object>
  purge: (run: PurgeRun, plan: PurgePlan) => Promise<object>
}

/**
 * Once a day: deletes for good what the app promised to delete, or, unless
 * `DATA_PURGE=on`, only logs how much is due. Both work from one plan of
 * what goes as a whole, so the report announces what `on` then deletes.
 * Steps that need no storage run first: one that hangs cannot starve them.
 * The log holds counts, never an id, a name or a storage key. A step that
 * fails does not stop the others; the run then ends as `failed` in
 * `scheduler_runs` and the next day tries again.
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
    private readonly planner: PurgePlanner,
    trips: TripPurge,
    accounts: AccountPurge,
    tombstones: TombstonePurge,
    expired: ExpiredRows
  ) {
    this.steps = [
      ...(['sync_mutations', 'user_tokens'] as const).map((table) => ({
        kind: table,
        count: async (now: Date, { whole }: PurgePlan) => ({
          rows: await expired.count(table, now, whole),
        }),
        purge: async (run: PurgeRun, { whole }: PurgePlan) => ({
          rows: await expired.purge(table, run, whole),
        }),
      })),
      {
        kind: 'tombstones',
        count: (now, { whole }) => tombstones.count(now, whole.tripIds),
        purge: (run, { whole }) => tombstones.purgeRows(run, whole.tripIds),
      },
      {
        kind: 'trips',
        count: (_now, { light, heavy }) => trips.count([...light.tripIds, ...heavy.tripIds]),
        purge: (run, { light }) => trips.purge(light.tripIds, run),
      },
      {
        kind: 'accounts',
        count: async (_now, { light, heavy, blocked }) => ({
          ...(await accounts.count([...light.groups, ...heavy.groups])),
          blocked: blocked.length,
        }),
        // Blocked accounts are counted and cost nothing: the cap is for the ones that go.
        purge: async (run, { light, blocked }) => ({
          ...(await accounts.purge(light.groups, run)),
          blocked: blocked.length,
        }),
      },
      { kind: 'trips', purge: (run, { heavy }) => trips.purge(heavy.tripIds, run) },
      { kind: 'accounts', purge: (run, { heavy }) => accounts.purge(heavy.groups, run) },
      {
        kind: 'tombstones',
        purge: (run, { whole }) => tombstones.purgeDocuments(run, whole.tripIds),
      },
    ]
  }

  async run(now: Date, run = new PurgeRun(now, this.clock)): Promise<void> {
    const { mode } = this.purgeSwitch
    const plan = await this.planner.plan(now)
    let counts: PurgeCounts = {}
    const failedKinds = new Set<string>()
    for (const { kind, count, purge } of this.steps) {
      try {
        const step = mode === 'on' ? await purge(run, plan) : await count?.(now, plan)
        counts = addCounts(counts, { [kind]: { ...step } as PurgeCounts })
      } catch (error) {
        failedKinds.add(kind)
        this.logger.error(
          { job: this.name, kind, failure: purgeFailure(error) },
          'a purge step failed'
        )
      }
    }
    this.logger.info(
      { job: this.name, mode, counts },
      mode === 'on' ? 'data purged' : 'data due to be purged (nothing was deleted)'
    )
    if (failedKinds.size > 0) {
      throw new Error(`data:purge failed for: ${[...failedKinds].join(', ')}`)
    }
  }
}
