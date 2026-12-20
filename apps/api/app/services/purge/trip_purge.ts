import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import db from '@adonisjs/lucid/services/db'
import type { QueryClientContract, TransactionClientContract } from '@adonisjs/lucid/types/database'
import Trip from '#models/trip'
import { isTripDue } from '#domain/data_retention'
import { DocumentFiles } from '#services/document_files'
import { purgeFailure } from '#services/purge/purge_failure'
import type { PurgeRun } from '#services/purge/purge_run'
import { tripDates } from '#services/trip_dates'

/** How far one trip got: `unfinished` ran out of time, `failed` met a storage that did not delete. */
export interface TripPurgeStep {
  outcome: 'purged' | 'failed' | 'unfinished'
  files: number
}

export interface TripPurgeResult {
  trips: number
  files: number
  failed: number
  unfinished: number
}

/**
 * Deletes trips in three moves: claim, files, rows.
 *
 * 1. **Claim**, a short transaction: lock the trip, ask again whether it is
 *    due, set `purge_started_at` and tombstone its memberships. Once it
 *    commits nothing brings the trip back, so no file is ever missing from
 *    a trip somebody can open.
 * 2. **Files**, with no transaction and no lock: a slow storage holds back
 *    neither a request nor the watermark of every device's pull. Each
 *    document's row goes right after its file, so a trip with more files
 *    than one run deletes goes on where the last run stopped.
 * 3. **Rows**, a short transaction: delete the trip, everything cascades.
 *
 * Whatever stops it after the claim (the storage, the clock, the process),
 * the mark and the row stay and the next run goes on from there; a file
 * that is already gone counts as deleted.
 *
 * The previous version of the app runs beside this one during an update and
 * does not know `purge_started_at`. It cannot restore a claimed trip
 * either: the trip has no live member, so its routes answer 404. Only a
 * request already past that check when the claim commits could write to the
 * trip; the row it answers with still goes, as the mark stays.
 */
@inject()
export class TripPurge {
  constructor(
    private readonly files: DocumentFiles,
    private readonly logger: Logger
  ) {}

  /** The trips and the files `purge` would delete. */
  async count(tripIds: string[]): Promise<{ trips: number; files: number }> {
    const [{ count }] = (await db
      .from('documents')
      .whereIn('trip_id', tripIds)
      .whereNotNull('storage_key')
      .count('* as count')) as [{ count: string }]
    return { trips: tripIds.length, files: Number(count) }
  }

  async purge(tripIds: string[], run: PurgeRun): Promise<TripPurgeResult> {
    const result: TripPurgeResult = { trips: 0, files: 0, failed: 0, unfinished: 0 }
    for (const id of tripIds) {
      if (!run.starts('trips')) break
      try {
        if (!(await db.transaction((trx) => this.claimDue(trx, id, run.now)))) continue
        const { outcome, files } = await this.finish(id, run)
        result.files += files
        if (outcome === 'purged') result.trips += 1
        else result[outcome] += 1
      } catch (error) {
        result.failed += 1
        this.logger.error({ failure: purgeFailure(error) }, 'a trip could not be purged')
      }
    }
    return result
  }

  /**
   * Marks trips the caller has locked in `trx` and decided to delete. They
   * are soft-deleted too, so every route, upload, invitation and sync push
   * refuses them.
   */
  async claim(trx: TransactionClientContract, tripIds: string[], now: Date): Promise<void> {
    await trx
      .from('trips')
      .whereIn('id', tripIds)
      .whereNull('purge_started_at')
      .update({ purge_started_at: now, deleted_at: trx.raw('coalesce(deleted_at, ?)', [now]) })
    await trx
      .from('trip_members')
      .whereIn('trip_id', tripIds)
      .whereNull('deleted_at')
      .update({ deleted_at: now })
  }

  /** Deletes the files, each with its document, and then the row of a claimed trip. */
  async finish(tripId: string, run: PurgeRun): Promise<TripPurgeStep> {
    let files = 0
    for (;;) {
      for (const document of await this.documentsWithFile(db.connection(), tripId)) {
        if (run.outOfTime) return { outcome: 'unfinished', files }
        if (!(await this.files.remove(document.storage_key))) return { outcome: 'failed', files }
        await db.from('documents').where('id', document.id).delete()
        files += 1
      }
      if (await db.transaction((trx) => this.deleteRow(trx, tripId))) {
        return { outcome: 'purged', files }
      }
    }
  }

  /** Locks the trip and claims it if it is still due (a claimed one always is). */
  private async claimDue(trx: TransactionClientContract, id: string, now: Date): Promise<boolean> {
    const trip = await Trip.query({ client: trx }).where('id', id).forUpdate().first()
    if (!trip || !isTripDue(tripDates(trip), now)) return false
    await this.claim(trx, [id], now)
    return true
  }

  /** False when a document whose file is still there landed after the files were listed. */
  private async deleteRow(trx: TransactionClientContract, tripId: string): Promise<boolean> {
    // Locked, no document can be added any more.
    await trx.from('trips').where('id', tripId).forUpdate().select('id')
    const left = await this.documentsWithFile(trx, tripId)
    if (left.length > 0) return false
    await trx.from('trips').where('id', tripId).whereNotNull('purge_started_at').delete()
    return true
  }

  private async documentsWithFile(
    client: QueryClientContract,
    tripId: string
  ): Promise<{ id: string; storage_key: string }[]> {
    return (await client
      .from('documents')
      .where('trip_id', tripId)
      .whereNotNull('storage_key')
      .orderBy('id')
      .select('id', 'storage_key')) as { id: string; storage_key: string }[]
  }
}
