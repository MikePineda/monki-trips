import { LoggerFactory } from '@adonisjs/core/factories/logger'
import type { Logger } from '@adonisjs/core/logger'

/** A logger that keeps its lines, to prove what a job says and what it never says. */
export class RecordedLogs {
  readonly lines: string[] = []
  readonly logger: Logger = new LoggerFactory()
    .merge({ enabled: true, level: 'trace' })
    .pushLogsTo(this.lines)
    .create()

  /** The parsed lines, oldest first. */
  entries(): Record<string, unknown>[] {
    return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  get text(): string {
    return this.lines.join('\n')
  }
}
