import { randomUUID } from 'node:crypto'
import { soloAccount, type E2eAccount, type SoloJourney } from '../accounts.ts'
import { ApiSession } from '../api-session.ts'
import { expect, test } from '../fixtures.ts'
import { SKIPPED_TIME, refuseEventChange } from '../refused-change.ts'
import { RAW_KEY, signIn } from '../sign-in.ts'

/** An empty trip of the journey's own account. */
async function freshTrip(project: string, journey: SoloJourney) {
  const solo = soloAccount(project, journey)
  const api = await ApiSession.signIn(solo)
  try {
    await api.deleteAllTrips()
    const tripId = await api.createTrip({
      name: 'Long way home',
      startsOn: '2027-03-26',
      endsOn: '2027-03-30',
      baseCurrency: 'EUR',
    })
    return { solo, tripId }
  } finally {
    await api.dispose()
  }
}

/**
 * J22: a session ends while the app is open. The change the person makes
 * next cannot be sent: the app asks them to sign in, comes back to the same
 * page and sends it. The refusal is the server's own, for a browser that no
 * longer holds the session cookie.
 */
test.describe('J22 the session ends with a change on the device', () => {
  test.use({ serviceWorkers: 'block' })

  let solo: E2eAccount
  let tripId: string

  test.beforeEach(async ({}, testInfo) => {
    ;({ solo, tripId } = await freshTrip(testInfo.project.name, 'j22'))
  })

  test('the app asks to sign in and then sends it', async ({ page, context }) => {
    await signIn(page, solo)
    await page.goto(`/t/${tripId}/more/tasks`)
    await expect(page.getByTestId('tasks.empty')).toBeVisible()
    await expect(page.getByTestId('shell.connection')).toHaveCount(0, { timeout: 15_000 })
    await context.clearCookies({ name: 'monkitrips_session' })

    await page.getByTestId('tasks.add.title').fill('Pack the charger')
    await page.getByTestId('tasks.add.submit').click()

    await expect(page).toHaveURL(
      `/login?returnUrl=${encodeURIComponent(`/t/${tripId}/more/tasks`)}`,
      { timeout: 15_000 }
    )
    await signIn(page, solo, new RegExp(`/t/${tripId}/more/tasks$`))
    const row = page.getByTestId('tasks.item')
    await expect(row).toContainText('Pack the charger')
    await expect(row.getByTestId('ui.checkRow.pending')).toHaveCount(0, { timeout: 15_000 })

    const api = await ApiSession.signIn(solo)
    try {
      const { tasks } = await api.snapshot(tripId)
      expect(tasks.map((task) => task.title)).toEqual(['Pack the charger'])
    } finally {
      await api.dispose()
    }
    expect(await page.locator('body').innerText()).not.toMatch(RAW_KEY)
  })
})

/**
 * J22 cold start: a refused value whose row an earlier version of the app
 * had overwritten shows on the first screen of a start with no network,
 * although the sync code now loads after that screen's.
 */
test.describe('J22 a refused value after a cold start with no network', () => {
  const NOTES = 'Bring a torch'
  let solo: E2eAccount
  let tripId: string
  const eventId = randomUUID()

  test.beforeEach(async ({}, testInfo) => {
    ;({ solo, tripId } = await freshTrip(testInfo.project.name, 'j22c'))
    const api = await ApiSession.signIn(solo)
    try {
      await api.push(tripId, [
        {
          entity: 'event',
          id: eventId,
          changes: {
            kind: 'tour',
            title: 'Night walk',
            startsLocal: '2027-03-27T21:00',
            startTz: SKIPPED_TIME.tz,
          },
        },
      ])
    } finally {
      await api.dispose()
    }
  })

  test('the first screen shows what the person typed', async ({ page, context }) => {
    await signIn(page, solo)
    await refuseEventChange(page, tripId, eventId, NOTES)
    await page.goto(`/t/${tripId}/plan/e/${eventId}`)
    await expect(page.getByRole('dialog')).toContainText(NOTES)

    await context.setOffline(true)
    // The row as an earlier version left it: the server's values, nothing pending.
    await page.evaluate(
      (id) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('monki-trips')
          open.onerror = () => reject(open.error)
          open.onsuccess = () => {
            const transaction = open.result.transaction('events', 'readwrite')
            const events = transaction.objectStore('events')
            const read = events.get(id)
            read.onsuccess = () => events.put({ ...read.result, notes: null, syncState: undefined })
            transaction.oncomplete = () => {
              open.result.close()
              resolve()
            }
            transaction.onerror = () => reject(transaction.error)
          }
        }),
      eventId
    )
    await page.reload()

    await expect(page.getByRole('dialog')).toContainText('Night walk')
    await expect(page.getByRole('dialog')).toContainText(NOTES)
  })
})
