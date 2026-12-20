import app from '@adonisjs/core/services/app'
import { Logger } from '@adonisjs/core/logger'
import drive from '@adonisjs/drive/services/main'
import { Clock } from '#services/clock'
import { DocumentFiles } from '#services/document_files'
import { PURGE_LIMITS, PurgeRun, type PurgeLimits } from '#services/purge/purge_run'
import { PurgeSwitch, type PurgeMode } from '#services/purge/purge_switch'
import { DataPurgeJob } from '#services/scheduler/data_purge_job'
import { PushPruneJob } from '#services/scheduler/push_prune_job'
import { RecordedLogs } from '#tests/helpers/recorded_logs'

class FixedSwitch extends PurgeSwitch {
  constructor(private readonly fixed: PurgeMode) {
    super()
  }

  override get mode(): PurgeMode {
    return this.fixed
  }
}

/**
 * The private store as it misbehaves in real life. A throw in `beforeDelete`
 * is a storage that refuses; a throw in `afterDelete` is one that deletes
 * and whose answer never arrives (the call timed out); with `dieAfter` the
 * process "dies" once that many files are gone: nothing after it runs.
 */
class HookedFiles extends DocumentFiles {
  constructor(
    logger: Logger,
    private readonly options: PurgeOptions,
    private readonly death: { gone: number; happened: () => void }
  ) {
    super(logger)
  }

  override async remove(key: string): Promise<boolean> {
    const removed = await super.remove(key)
    this.death.gone += 1
    if (this.death.gone === this.options.dieAfter) {
      this.death.happened()
      await new Promise<never>(() => {})
    }
    return removed
  }

  protected override async delete(key: string): Promise<void> {
    await this.options.beforeFileDelete?.(key)
    await drive.use().delete(key)
    await this.options.afterFileDelete?.(key)
  }
}

export interface PurgeOptions {
  /** Default `on`; `null` leaves the real switch, which reads the environment. */
  mode?: PurgeMode | null
  limits?: Partial<PurgeLimits>
  beforeFileDelete?: (key: string) => Promise<void> | void
  afterFileDelete?: (key: string) => Promise<void> | void
  /** The process dies after this many files: the run never goes on. */
  dieAfter?: number
}

/** Runs a job made by the container with the given switch, storage and a recording logger. */
async function withPurgeBindings(
  options: PurgeOptions,
  work: () => Promise<void>
): Promise<RecordedLogs> {
  const { mode = 'on' } = options
  const logs = new RecordedLogs()
  app.container.swap(Logger, () => logs.logger)
  if (mode !== null) app.container.swap(PurgeSwitch, () => new FixedSwitch(mode))
  const died = Promise.withResolvers<void>()
  const death = { gone: 0, happened: died.resolve }
  app.container.swap(DocumentFiles, () => new HookedFiles(logs.logger, options, death))
  try {
    await Promise.race([work(), died.promise])
    return logs
  } finally {
    app.container.restoreAll([Logger, PurgeSwitch, DocumentFiles])
  }
}

/** One run of `data:purge` at `now`. */
export async function runDataPurge(now: Date, options: PurgeOptions = {}): Promise<RecordedLogs> {
  return withPurgeBindings(options, async () => {
    const job = await app.container.make(DataPurgeJob)
    const clock = await app.container.make(Clock)
    await job.run(now, new PurgeRun(now, clock, { ...PURGE_LIMITS, ...options.limits }))
  })
}

/** One run of `push:prune` at `now`. */
export async function runPushPrune(now: Date, options: PurgeOptions = {}): Promise<RecordedLogs> {
  return withPurgeBindings(options, async () => {
    const job = await app.container.make(PushPruneJob)
    await job.run(now)
  })
}

/** The `counts` of the run's summary line. */
export function purgeCounts(logs: RecordedLogs): Record<string, Record<string, unknown>> {
  const summary = logs.entries().find((entry) => 'counts' in entry)
  return summary?.['counts'] as Record<string, Record<string, unknown>>
}
