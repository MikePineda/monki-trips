import db from '@adonisjs/lucid/services/db'
import limiter from '@adonisjs/limiter/services/main'
import type { LimiterStoreContract } from '@adonisjs/limiter/types'

/**
 * Makes the throttles follow the test that is running. The limiter keeps
 * every store it builds, and a store keeps the database client it was built
 * with: the global transaction of the first test that used it. Later tests
 * would count on that old connection, outside their own transaction, and
 * fail once the pool closes it ("Client was closed and is not queryable").
 * Here a store is rebuilt whenever the current client is another one.
 */
export function keepLimiterInTransaction(): void {
  const build = limiter.config.stores.database
  limiter.config.stores.database = (options) => {
    let client = db.connection()
    let store = build(options)
    const current = (): LimiterStoreContract => {
      const now = db.connection()
      if (now !== client) {
        client = now
        store = build(options)
      }
      return store
    }
    return new Proxy(store, {
      get(_target, property) {
        const target = current()
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
}
