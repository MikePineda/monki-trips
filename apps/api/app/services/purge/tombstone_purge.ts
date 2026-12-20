import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { isTombstoneDue, tombstoneCutoff } from '#domain/data_retention'
import { DocumentFiles } from '#services/purge/document_files'
import { purgeFailure } from '#services/purge/purge_failure'
import type { PurgeRun } from '#services/purge/purge_run'
import {
  TOMBSTONE_TABLES,
  tombstoneTable,
  type TombstoneTable,
} from '#services/purge/tombstone_tables'

export interface TombstoneCounts {
  /** Rows per table. */
  tombstones: Record<string, number>
  /** Due tombstones that stay because another row still points at them. */
  held: number
  /** Files of due document tombstones, held ones included. */
  documentFiles: number
}

/** SQL: no row points at `alias`. */
function unlinked(entry: TombstoneTable, alias: string): string {
  const conditions = entry.referencedBy.map(
    (ref) =>
      `not exists (select 1 from ${ref.table} child
                   where child.${ref.column} = ${alias}.${entry.idColumn})`
  )
  return conditions.length > 0 ? conditions.join(' and ') : 'true'
}

/**
 * SQL: `alias` is a due tombstone and every row that points at it would go
 * before it. Reads the state `purge` reaches after deleting the children
 * first, without deleting anything. Takes the cutoff as `:cutoff`.
 */
function wouldGo(entry: TombstoneTable, alias: string): string {
  const conditions = entry.referencedBy.map((ref, index) => {
    const child = `${alias}_${index}`
    return `not exists (select 1 from ${ref.table} ${child}
                        where ${child}.${ref.column} = ${alias}.${entry.idColumn}
                          and not (${wouldGo(tombstoneTable(ref.table), child)}))`
  })
  return [`${alias}.deleted_at is not null and ${alias}.deleted_at < :cutoff`, ...conditions].join(
    ' and '
  )
}

/**
 * Deletes soft-deleted rows past the sync horizon, children first.
 *
 * A tombstone goes only when no row points at it any more. Deleting one
 * that is still linked would either cascade to live rows (the seats and
 * shares of a traveller) or make Postgres null the link (`ON DELETE SET
 * NULL`), which fires `sync_stamp()` and sends the linked rows to every
 * device again, an expense without its payer among them. So a linked
 * tombstone is held until the link goes, at the latest with the trip. The
 * file of a deleted document does not wait for that: only its row does.
 */
@inject()
export class TombstonePurge {
  constructor(
    private readonly files: DocumentFiles,
    private readonly logger: Logger
  ) {}

  async count(now: Date): Promise<TombstoneCounts> {
    const cutoff = tombstoneCutoff(now)
    const tombstones: Record<string, number> = {}
    let held = 0
    for (const entry of TOMBSTONE_TABLES) {
      const { rows } = await db.rawQuery<{ rows: { due: string; going: string }[] }>(
        `select count(*) as due, count(*) filter (where ${wouldGo(entry, 't')}) as going
         from ${entry.table} t where t.deleted_at < :cutoff`,
        { cutoff }
      )
      tombstones[entry.table] = Number(rows[0].going)
      held += Number(rows[0].due) - Number(rows[0].going)
    }
    const [files] = (await db
      .from('documents')
      .where('deleted_at', '<', cutoff)
      .whereNotNull('storage_key')
      .count('* as count')) as { count: string }[]
    return { tombstones, held, documentFiles: Number(files.count) }
  }

  async purge(run: PurgeRun): Promise<TombstoneCounts & { failed: number }> {
    const tombstones: Record<string, number> = {}
    let documentFiles = 0
    let failed = 0
    for (const entry of TOMBSTONE_TABLES) {
      if (entry.table === 'documents') {
        const documents = await this.purgeDocuments(entry, run)
        tombstones[entry.table] = documents.rows
        documentFiles = documents.files
        failed = documents.failed
      } else {
        tombstones[entry.table] = await this.purgeRows(entry, run)
      }
    }
    return { tombstones, held: await this.countLinked(run.now), documentFiles, failed }
  }

  /** Due tombstones another row points at. */
  private async countLinked(now: Date): Promise<number> {
    let linked = 0
    for (const entry of TOMBSTONE_TABLES) {
      const { rows } = await db.rawQuery<{ rows: { count: string }[] }>(
        `select count(*) as count from ${entry.table} t
         where t.deleted_at < ? and not (${unlinked(entry, 't')})`,
        [tombstoneCutoff(now)]
      )
      linked += Number(rows[0].count)
    }
    return linked
  }

  /** Bulk delete of one table, batch by batch. The inner select locks the rows it returns. */
  private async purgeRows(entry: TombstoneTable, run: PurgeRun): Promise<number> {
    const { table, idColumn } = entry
    let deleted = 0
    while (deleted < run.limits.rowsPerRun && !run.outOfTime) {
      const size = Math.min(run.limits.rowsPerBatch, run.limits.rowsPerRun - deleted)
      const { rowCount } = await db.rawQuery<{ rowCount: number }>(
        `delete from ${table} where ${idColumn} in (
           select t.${idColumn} from ${table} t
           where t.deleted_at < ? and ${unlinked(entry, 't')}
           limit ? for update skip locked
         )`,
        [tombstoneCutoff(run.now), size]
      )
      deleted += rowCount
      if (rowCount < size) break
    }
    return deleted
  }

  /**
   * Documents one at a time, file before row. Unlinked ones come first, so
   * held ones (whose file is deleted again, a no-op) never use up the run.
   */
  private async purgeDocuments(
    entry: TombstoneTable,
    run: PurgeRun
  ): Promise<{ rows: number; files: number; failed: number }> {
    const result = { rows: 0, files: 0, failed: 0 }
    const { rows } = await db.rawQuery<{ rows: { id: string }[] }>(
      `select t.id from documents t where t.deleted_at < ?
       order by (${unlinked(entry, 't')}) desc, t.deleted_at desc, t.id
       limit ?`,
      [tombstoneCutoff(run.now), run.limits.itemsPerRun]
    )
    for (const { id } of rows) {
      if (run.outOfTime) break
      try {
        const outcome = await db.transaction((trx) => this.purgeDocument(trx, entry, id, run.now))
        if (outcome.failed) result.failed += 1
        if (outcome.file) result.files += 1
        if (outcome.row) result.rows += 1
      } catch (error) {
        result.failed += 1
        this.logger.error({ failure: purgeFailure(error) }, 'a document could not be purged')
      }
    }
    return result
  }

  private async purgeDocument(
    trx: TransactionClientContract,
    entry: TombstoneTable,
    id: string,
    now: Date
  ): Promise<{ file: boolean; row: boolean; failed: boolean }> {
    const document = (await trx
      .from('documents')
      .where('id', id)
      .forUpdate()
      .select('storage_key', 'deleted_at')
      .first()) as { storage_key: string | null; deleted_at: Date | null } | null
    if (!document || !isTombstoneDue(document.deleted_at, now)) {
      return { file: false, row: false, failed: false }
    }
    const hasFile = document.storage_key !== null
    if (hasFile && !(await this.files.remove(document.storage_key!))) {
      return { file: false, row: false, failed: true }
    }
    const { rowCount } = await trx.rawQuery<{ rowCount: number }>(
      `delete from documents t where t.id = ? and ${unlinked(entry, 't')}`,
      [id]
    )
    return { file: hasFile, row: rowCount > 0, failed: false }
  }
}
