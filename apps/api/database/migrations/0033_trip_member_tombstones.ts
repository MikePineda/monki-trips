import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * A membership outlives its account as a tombstone, so the devices of the
 * other members learn that the person is gone. Deleting the account nulls
 * `user_id` instead of deleting the row, and the CHECK allows that only for
 * a tombstone: an account with a live membership cannot be deleted at all.
 * Both versions of the app read live rows only, which always have a user.
 */
export default class extends BaseSchema {
  protected tableName = 'trip_members'

  async up() {
    this.schema.raw(`
      ALTER TABLE trip_members
        ALTER COLUMN user_id DROP NOT NULL,
        DROP CONSTRAINT trip_members_user_id_foreign,
        ADD CONSTRAINT trip_members_user_id_foreign
          FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
        ADD CONSTRAINT trip_members_live_user_check
          CHECK (user_id IS NOT NULL OR deleted_at IS NOT NULL)
    `)
  }

  async down() {
    this.schema.raw(`DELETE FROM trip_members WHERE user_id IS NULL`)
    this.schema.raw(`
      ALTER TABLE trip_members
        DROP CONSTRAINT trip_members_live_user_check,
        DROP CONSTRAINT trip_members_user_id_foreign,
        ADD CONSTRAINT trip_members_user_id_foreign
          FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
        ALTER COLUMN user_id SET NOT NULL
    `)
  }
}
