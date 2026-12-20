import env from '#start/env'

export type PurgeMode = 'report' | 'on'

/**
 * Whether the purge jobs delete or only count (`DATA_PURGE`). Anything but
 * an explicit `on` is a report. Specs swap the class in the container.
 */
export class PurgeSwitch {
  get mode(): PurgeMode {
    return env.get('DATA_PURGE') === 'on' ? 'on' : 'report'
  }
}
