import { soloAccount, type E2eAccount } from '../accounts.ts'
import { ApiSession } from '../api-session.ts'
import { expect, test } from '../fixtures.ts'
import { isoDay } from '../narrow-trip.ts'
import { signIn } from '../sign-in.ts'

/**
 * J23: a deleted trip is found under "Recently deleted" and restored: it
 * leaves that section, is back in the list and opens with its content. The
 * section needs the server, so it goes away with the connection. Its
 * accessibility is part of the "trips" screen of a11y.spec.ts.
 */
test.describe('J23 recently deleted trips', () => {
  let solo: E2eAccount
  let name: string

  test.beforeEach(async ({}, testInfo) => {
    solo = soloAccount(testInfo.project.name, 'j23')
    // A name of its own: the account keeps the deleted trips of earlier runs.
    name = `Harbour weekend ${Date.now()}`
    const api = await ApiSession.signIn(solo)
    try {
      await api.deleteAllTrips()
      const tripId = await api.createTrip({
        name,
        startsOn: isoDay(20),
        endsOn: isoDay(22),
        baseCurrency: 'EUR',
      })
      await api.push(tripId, [
        {
          entity: 'task',
          id: crypto.randomUUID(),
          changes: { title: 'Pack the lantern' },
        },
      ])
      await api.deleteTrip(tripId)
    } finally {
      await api.dispose()
    }
  })

  test('a deleted trip is restored from the trip list and comes back with its content', async ({
    page,
    context,
  }) => {
    await signIn(page, solo)
    await page.goto('/trips')
    await expect(page.getByTestId('trips.empty')).toBeVisible()
    const deleted = page
      .getByTestId('trips.deleted')
      .getByRole('listitem')
      .filter({ hasText: name })
    await expect(deleted).toContainText('Deleted for good on')

    await context.setOffline(true)
    await expect(page.getByTestId('trips.deleted')).toHaveCount(0)
    await context.setOffline(false)

    await deleted.getByRole('button', { name: `Restore ${name}` }).click()

    await expect(page.getByTestId('ui.toast')).toContainText(`${name} is back in your trips.`)
    await expect(deleted).toHaveCount(0)
    const item = page.getByTestId('trips.item').filter({ hasText: name })
    await expect(item).toHaveCount(1)

    await item.click()
    await expect(page.getByTestId('shell.name')).toHaveText(name)
    const tripUrl = new URL(page.url()).pathname.replace(/\/today$/, '')
    await page.goto(`${tripUrl}/more/tasks`)
    await expect(page.getByText('Pack the lantern')).toBeVisible()
  })
})
