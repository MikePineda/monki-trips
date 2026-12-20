import app from '@adonisjs/core/services/app'
import { Logger } from '@adonisjs/core/logger'
import drive from '@adonisjs/drive/services/main'
import { Clock } from '#services/clock'
import { DocumentFiles } from '#services/purge/document_files'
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

/** The private store with a hook before each deletion: throw in it and the storage "fails". */
class HookedFiles extends DocumentFiles {
  constructor(
    logger: Logger,
    private readonly beforeDelete: (key: string) => Promise<void> | void
  ) {
    super(logger)
  }

  protected override async delete(key: string): Promise<void> {
    await this.beforeDelete(key)
    await drive.use().delete(key)
  }
}

export interface PurgeOptions {
  /** Default `on`; `null` leaves the real switch, which reads the environment. */
  mode?: PurgeMode | null
  limits?: Partial<PurgeLimits>
  beforeFileDelete?: (key: string) => Promise<void> | void
}

/** Runs a job made by the container with the given switch, storage and a recording logger. */
async function withPurgeBindings(
  options: PurgeOptions,
  work: () => Promise<void>
): Promise<RecordedLogs> {
  const { mode = 'on', beforeFileDelete } = options
  const logs = new RecordedLogs()
  app.container.swap(Logger, () => logs.logger)
  if (mode !== null) app.container.swap(PurgeSwitch, () => new FixedSwitch(mode))
  if (beforeFileDelete) {
    app.container.swap(DocumentFiles, () => new HookedFiles(logs.logger, beforeFileDelete))
  }
  try {
    await work()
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
