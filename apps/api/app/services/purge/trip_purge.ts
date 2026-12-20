import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import Trip from '#models/trip'
import { isTripDue } from '#domain/data_retention'
import { DocumentFiles } from '#services/purge/document_files'
import { purgeFailure } from '#services/purge/purge_failure'
import type { PurgeRun } from '#services/purge/purge_run'

/**
 * Deletes trips whose restore window has ended. One transaction per trip:
 * lock the row, ask again whether it is due, delete its files, delete the
 * row (everything in the trip cascades), commit. `POST /restore` locks the
 * same row, so it either comes first (the trip survives whole) or finds no
 * trip (404).
 */
@inject()
export class TripPurge {
  constructor(
    private readonly files: DocumentFiles,
    private readonly logger: Logger
  ) {}

  /** Ids of the trips due at `now`, longest overdue first. */
  async dueIds(now: Date, limit?: number): Promise<string[]> {
    const query = db
      .from('trips')
      .whereNotNull('deleted_at')
      .where('purge_after', '<=', now)
      .orderBy('purge_after')
      .orderBy('id')
      .select('id')
    if (limit !== undefined) query.limit(limit)
    return ((await query) as { id: string }[]).map((row) => row.id)
  }

  async count(now: Date): Promise<{ trips: number }> {
    const ids = await this.dueIds(now)
    return { trips: ids.length }
  }

  async purge(run: PurgeRun): Promise<{ trips: number; failed: number }> {
    const result = { trips: 0, failed: 0 }
    for (const id of await this.dueIds(run.now, run.limits.itemsPerRun)) {
      if (run.outOfTime) break
      try {
        const outcome = await db.transaction((trx) => this.purgeOne(trx, id, run.now))
        if (outcome === 'purged') result.trips += 1
        if (outcome === 'failed') result.failed += 1
      } catch (error) {
        result.failed += 1
        this.logger.error({ failure: purgeFailure(error) }, 'a trip could not be purged')
      }
    }
    return result
  }

  private async purgeOne(
    trx: TransactionClientContract,
    id: string,
    now: Date
  ): Promise<'purged' | 'kept' | 'failed'> {
    const trip = await Trip.query({ client: trx }).where('id', id).forUpdate().first()
    if (!trip) return 'kept'
    const due = isTripDue(
      {
        deletedAt: trip.deletedAt?.toJSDate() ?? null,
        purgeAfter: trip.purgeAfter?.toJSDate() ?? null,
      },
      now
    )
    if (!due) return 'kept'
    return (await this.purgeLocked(trx, id, now)) ? 'purged' : 'failed'
  }

  /**
   * Deletes the files and then the row of a trip the caller has locked in
   * `trx` and decided to delete. Stops at the first file the storage does
   * not delete and answers false: the trip stays for the next run. The
   * documents whose file is already gone become tombstones, so a trip that
   * is restored after all never shows a document it cannot open.
   */
  async purgeLocked(trx: TransactionClientContract, tripId: string, now: Date): Promise<boolean> {
    const documents = (await trx
      .from('documents')
      .where('trip_id', tripId)
      .whereNotNull('storage_key')
      .orderBy('id')
      .select('id', 'storage_key')) as { id: string; storage_key: string }[]
    const removed: string[] = []
    for (const document of documents) {
      if (!(await this.files.remove(document.storage_key))) {
        await trx
          .from('documents')
          .whereIn('id', removed)
          .whereNull('deleted_at')
          .update({ deleted_at: now })
        return false
      }
      removed.push(document.id)
    }
    await trx.from('trips').where('id', tripId).delete()
    return true
  }
}
