import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import drive from '@adonisjs/drive/services/main'
import { purgeFailure } from '#services/purge/purge_failure'

/**
 * A storage call that takes longer counts as failed, though the storage may
 * still finish it: callers never conclude that the file is still there.
 */
export const DELETE_TIMEOUT_MS = 10_000

/** Deletes the bytes of documents from the private store. No caller holds a transaction meanwhile. */
@inject()
export class DocumentFiles {
  constructor(private readonly logger: Logger) {}

  /**
   * Whether the object is gone. One that was already missing is gone too
   * (both drivers answer its deletion like any other). A failure is logged
   * without the key and answers false: the caller keeps the row.
   */
  async remove(key: string): Promise<boolean> {
    try {
      await this.withTimeout(this.delete(key))
      return true
    } catch (error) {
      this.logger.error({ failure: purgeFailure(error) }, 'a document file could not be deleted')
      return false
    }
  }

  /** The storage call itself; specs replace it to fail. */
  protected async delete(key: string): Promise<void> {
    await drive.use().delete(key)
  }

  private async withTimeout(work: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), DELETE_TIMEOUT_MS)
    })
    try {
      await Promise.race([work, timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}
