import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * The phone number of an event's place (the front desk of a lodging, a
 * restaurant), as people write it. Nullable and without a default: the
 * previous version runs beside this one, neither reads nor writes the
 * column, and a mutation that does not carry `phone` leaves it alone.
 */
export default class extends BaseSchema {
  protected tableName = 'events'

  async up() {
    this.schema.alterTable(this.tableName, (table) => {
      table.text('phone').nullable()
    })
  }

  async down() {
    this.schema.alterTable(this.tableName, (table) => {
      table.dropColumn('phone')
    })
  }
}
