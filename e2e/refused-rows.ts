import type { Page } from '@playwright/test'

type LocalTable = 'events' | 'tasks' | 'expenses'

/**
 * Leaves every row of a table on the device as a refused change leaves it
 * (`syncState: 'failed'`), with `changes` on top. For the specs that look
 * at the mark alone; the journeys use a refusal of the server
 * (refused-change.ts). Seen on the next page load.
 *
 * The page stops syncing from here on: no outbox entry backs these rows, so
 * a pull still on its way would rightly bring back the server's.
 */
export async function refuseLocalRows(
  page: Page,
  table: LocalTable,
  changes: Record<string, unknown> = {}
): Promise<void> {
  await page.route(/\/api\/v1\/.*(sync\/|\/snapshot)/, (route) => route.abort())
  // Drops a pull that had already left.
  await page.reload()
  await page.evaluate(
    ([name, patch]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('monki-trips')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const transaction = open.result.transaction(name, 'readwrite')
          const cursor = transaction.objectStore(name).openCursor()
          cursor.onsuccess = () => {
            if (cursor.result) {
              cursor.result.update({ ...cursor.result.value, ...patch, syncState: 'failed' })
              cursor.result.continue()
            }
          }
          transaction.oncomplete = () => {
            open.result.close()
            resolve()
          }
          transaction.onerror = () => reject(transaction.error)
        }
      }),
    [table, changes] as const
  )
}
