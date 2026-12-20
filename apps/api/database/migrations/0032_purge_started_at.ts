import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * When `data:purge` claimed a trip or an account: from that commit on its
 * files are being deleted and nothing brings it back (see `TripPurge` and
 * `AccountPurge`). Null for everything else. Nullable and without a
 * default: the previous version runs beside this one and ignores it.
 */
export default class extends BaseSchema {
  async up() {
    for (const tableName of ['trips', 'users']) {
      this.schema.alterTable(tableName, (table) => {
        table.timestamp('purge_started_at', { useTz: true }).nullable()
      })
    }
  }

  async down() {
    for (const tableName of ['trips', 'users']) {
      this.schema.alterTable(tableName, (table) => {
        table.dropColumn('purge_started_at')
      })
    }
  }
}
