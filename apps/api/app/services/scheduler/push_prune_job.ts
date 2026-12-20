import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import { Clock } from '#services/clock'
import { ExpiredRows } from '#services/purge/expired_rows'
import { PurgeRun } from '#services/purge/purge_run'
import { PurgeSwitch } from '#services/purge/purge_switch'
import type { ScheduledJob } from '#services/scheduler/scheduled_job'

/**
 * Once a day: deletes push subscriptions that keep failing and have not
 * worked for weeks (`data_retention.ts` has the numbers) or, unless
 * `DATA_PURGE=on`, only logs how many there are. Endpoints a push service
 * reports gone are already deleted at send time (`PushNotifications`).
 */
@inject()
export class PushPruneJob implements ScheduledJob {
  readonly name = 'push:prune'
  readonly interval = 'day' as const

  constructor(
    private readonly logger: Logger,
    private readonly purgeSwitch: PurgeSwitch,
    private readonly clock: Clock,
    private readonly expired: ExpiredRows
  ) {}

  async run(now: Date): Promise<void> {
    const { mode } = this.purgeSwitch
    const rows =
      mode === 'on'
        ? await this.expired.purge('push_subscriptions', new PurgeRun(now, this.clock))
        : await this.expired.count('push_subscriptions', now)
    this.logger.info(
      { job: this.name, mode, counts: { push_subscriptions: { rows } } },
      mode === 'on'
        ? 'failing push subscriptions deleted'
        : 'failing push subscriptions due to be deleted (nothing was deleted)'
    )
  }
}
