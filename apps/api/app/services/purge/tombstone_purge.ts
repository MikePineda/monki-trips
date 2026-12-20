import { inject } from '@adonisjs/core'
import { Logger } from '@adonisjs/core/logger'
import db from '@adonisjs/lucid/services/db'
import { syncHorizon } from '#domain/data_retention'
import { DocumentFiles } from '#services/document_files'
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

/**
 * SQL: `t` is a tombstone past the horizon, and not inside a trip that goes
 * as a whole (it cascades then). Takes `:cutoff` and `:trips`.
 */
const DUE = `t.deleted_at < :cutoff and t.trip_id <> all(cast(:trips as uuid[]))`

/** SQL: a document whose bytes are in the store. */
const HAS_FILE = 't.storage_key is not null'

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
 *
 * Two passes: `purgeRows` takes everything that needs no storage;
 * `purgeDocuments` the documents with a file and what only they held back.
 * Nothing is locked while the storage works, and nothing needs to be: no
 * request brings a tombstone back.
 */
@inject()
export class TombstonePurge {
  constructor(
    private readonly files: DocumentFiles,
    private readonly logger: Logger
  ) {}

  /** What both passes would do, without doing it. `wholeTrips` go as a whole and are left out. */
  async count(now: Date, wholeTrips: string[]): Promise<TombstoneCounts> {
    const due = { cutoff: syncHorizon(now), trips: wholeTrips }
    const tombstones: Record<string, number> = {}
    let held = 0
    for (const entry of TOMBSTONE_TABLES) {
      const { rows } = await db.rawQuery<{ rows: { due: string; going: string }[] }>(
        `select count(*) as due, count(*) filter (where ${wouldGo(entry, 't')}) as going
         from ${entry.table} t where ${DUE}`,
        due
      )
      tombstones[entry.table] = Number(rows[0].going)
      held += Number(rows[0].due) - Number(rows[0].going)
    }
    const files = await db.rawQuery<{ rows: { count: string }[] }>(
      `select count(*) as count from documents t where ${DUE} and ${HAS_FILE}`,
      due
    )
    return { tombstones, held, documentFiles: Number(files.rows[0].count) }
  }

  /** First pass: every due tombstone that has no file and that no row points at. */
  async purgeRows(
    run: PurgeRun,
    wholeTrips: string[]
  ): Promise<{ tombstones: Record<string, number> }> {
    const tombstones: Record<string, number> = {}
    for (const entry of TOMBSTONE_TABLES) {
      tombstones[entry.table] = await this.purgeTable(entry, run, wholeTrips)
    }
    return { tombstones }
  }

  /** Second pass: documents with a file, then the rows they were the last to point at. */
  async purgeDocuments(
    run: PurgeRun,
    wholeTrips: string[]
  ): Promise<TombstoneCounts & { failed: number }> {
    const documents = await this.purgeFiles(run, wholeTrips)
    const tombstones: Record<string, number> = { documents: documents.rows }
    const order = TOMBSTONE_TABLES.findIndex(({ table }) => table === 'documents')
    for (const entry of TOMBSTONE_TABLES.slice(order + 1)) {
      tombstones[entry.table] = await this.purgeTable(entry, run, wholeTrips)
    }
    const held = await this.countLinked(run.now, wholeTrips)
    return { tombstones, held, documentFiles: documents.files, failed: documents.failed }
  }

  /** Due tombstones another row points at. */
  private async countLinked(now: Date, wholeTrips: string[]): Promise<number> {
    let linked = 0
    for (const entry of TOMBSTONE_TABLES) {
      const { rows } = await db.rawQuery<{ rows: { count: string }[] }>(
        `select count(*) as count from ${entry.table} t where ${DUE} and not (${unlinked(entry, 't')})`,
        { cutoff: syncHorizon(now), trips: wholeTrips }
      )
      linked += Number(rows[0].count)
    }
    return linked
  }

  /**
   * Bulk delete of one table, batch by batch. The inner select locks the
   * rows it returns and runs once (see `ExpiredRows.purge`).
   */
  private async purgeTable(
    entry: TombstoneTable,
    run: PurgeRun,
    wholeTrips: string[]
  ): Promise<number> {
    const { table, idColumn } = entry
    const withoutFile = table === 'documents' ? `and not (${HAS_FILE})` : ''
    let deleted = 0
    while (deleted < run.limits.rowsPerRun && !run.outOfTime) {
      const size = Math.min(run.limits.rowsPerBatch, run.limits.rowsPerRun - deleted)
      const { rowCount } = await db.rawQuery<{ rowCount: number }>(
        `delete from ${table} where ${idColumn} = any(array(
           select t.${idColumn} from ${table} t
           where ${DUE} ${withoutFile} and ${unlinked(entry, 't')}
           limit :size for update skip locked
         ))`,
        { cutoff: syncHorizon(run.now), trips: wholeTrips, size }
      )
      deleted += rowCount
      if (rowCount < size) break
    }
    return deleted
  }

  /**
   * One document at a time, file before row. Unlinked ones come first, so
   * held ones (whose file is deleted again, a no-op) never use up the run.
   */
  private async purgeFiles(
    run: PurgeRun,
    wholeTrips: string[]
  ): Promise<{ rows: number; files: number; failed: number }> {
    const result = { rows: 0, files: 0, failed: 0 }
    const entry = tombstoneTable('documents')
    const { rows } = await db.rawQuery<{ rows: { id: string; storage_key: string }[] }>(
      `select t.id, t.storage_key from documents t where ${DUE} and ${HAS_FILE}
       order by (${unlinked(entry, 't')}) desc, t.deleted_at desc, t.id
       limit :size`,
      { cutoff: syncHorizon(run.now), trips: wholeTrips, size: run.limits.itemsPerRun }
    )
    for (const document of rows) {
      if (run.outOfTime) break
      if (!(await this.files.remove(document.storage_key))) {
        result.failed += 1
        continue
      }
      result.files += 1
      try {
        const { rowCount } = await db.rawQuery<{ rowCount: number }>(
          `delete from documents t
           where t.id = ? and t.deleted_at is not null and ${unlinked(entry, 't')}`,
          [document.id]
        )
        result.rows += rowCount
      } catch (error) {
        result.failed += 1
        this.logger.error({ failure: purgeFailure(error) }, 'a document could not be purged')
      }
    }
    return result
  }
}
