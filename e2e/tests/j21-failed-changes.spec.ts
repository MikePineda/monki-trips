import { randomUUID } from 'node:crypto'
import { soloAccount, type E2eAccount } from '../accounts.ts'
import { ApiSession } from '../api-session.ts'
import { expect, test } from '../fixtures.ts'
import { SKIPPED_TIME, openPendingSheet, refuseEventChange } from '../refused-change.ts'
import { RAW_KEY, signIn } from '../sign-in.ts'

/**
 * J21: the server refuses a change made on the device and the person
 * resolves it from the header. The refusal is the server's own: the event
 * moves to a local time the clocks skipped, which the form does not check
 * (e2e/refused-change.ts). Opened, the time is fixed and accepted on its
 * own; what else that save carried (the notes) is still refused and only
 * Retry takes it to the server. Discarded, the server's version shows again.
 * The event says so too, and its own "Review" leads to the same sheet.
 */
test.use({ serviceWorkers: 'block' })

const NOTES = 'Bring a torch'

test.describe('J21 changes the server refuses', () => {
  // Both tests start by wiping the account's trips: run them one after the other.
  test.describe.configure({ mode: 'default' })

  let solo: E2eAccount
  let tripId: string
  let eventId: string

  test.beforeEach(async ({}, testInfo) => {
    solo = soloAccount(testInfo.project.name, 'j21')
    eventId = randomUUID()
    const api = await ApiSession.signIn(solo)
    try {
      await api.deleteAllTrips()
      tripId = await api.createTrip({
        name: 'Clock change escape',
        startsOn: '2027-03-26',
        endsOn: '2027-03-30',
        baseCurrency: 'EUR',
      })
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

  /** What the server holds of the event: its start, to the minute, and its notes. */
  async function onServer(): Promise<{ start: string | undefined; notes: string | null }> {
    const api = await ApiSession.signIn(solo)
    try {
      const { events } = await api.snapshot(tripId)
      const event = events.find((row) => row.id === eventId)
      return { start: event?.startsLocal?.slice(0, 16), notes: event?.notes ?? null }
    } finally {
      await api.dispose()
    }
  }

  test('a refused change is opened, fixed, retried and accepted', async ({ page }) => {
    await signIn(page, solo)
    await refuseEventChange(page, tripId, eventId, NOTES)
    await expect(page.getByTestId('shell.connection')).toContainText('1 change needs attention')
    expect(await onServer()).toEqual({ start: '2027-03-27T21:00', notes: null })

    let sheet = await openPendingSheet(page)
    const item = sheet.getByTestId('pending.item')
    await expect(item).toHaveCount(1)
    await expect(item.getByTestId('pending.item.name')).toHaveText('Night walk')
    await expect(item.getByTestId('pending.item.what')).toHaveText(
      'Event · Change · Clock change escape'
    )
    await expect(item.getByTestId('pending.item.message')).toContainText('the clocks skipped it')
    expect(await page.locator('body').innerText()).not.toMatch(RAW_KEY)

    // Open: the event's own sheet, with the refused values still on the device.
    await item.getByTestId('pending.open').click()
    await expect(page).toHaveURL(new RegExp(`/t/${tripId}/plan/e/${eventId}$`))
    await expect(sheet).toHaveCount(0)
    await page.getByRole('dialog').getByTestId('events.detail.edit').click()
    const form = page.getByRole('dialog')
    await expect(form.getByTestId('events.form.startTime')).toHaveValue(SKIPPED_TIME.time)
    await expect(form.getByTestId('events.form.notes')).toHaveValue(NOTES)
    await form.getByTestId('events.form.startTime').fill('03:30')
    await form.getByTestId('events.form.submit').click()
    await expect(form.getByTestId('events.form.submit')).toHaveCount(0)

    // The fix went on its own; the notes still wait for a decision, and only Retry sends them.
    await expect
      .poll(onServer, { timeout: 15_000 })
      .toEqual({ start: '2027-03-28T03:30', notes: null })
    await page.goto(`/t/${tripId}/plan`)
    sheet = await openPendingSheet(page)
    await sheet.getByTestId('pending.retry').click()
    await expect(sheet).toHaveCount(0)
    await expect(page.getByTestId('shell.connection')).toHaveCount(0, { timeout: 15_000 })
    expect(await onServer()).toEqual({ start: '2027-03-28T03:30', notes: NOTES })
    await expect(
      page.locator('[data-testid="plan.day"][data-date="2027-03-28"]').getByTestId('plan.event')
    ).toContainText('03:30')
  })

  test('the event is marked where it is and solved from its own detail', async ({ page }) => {
    await signIn(page, solo)
    await refuseEventChange(page, tripId, eventId)
    const row = page.getByTestId('plan.event')
    await expect(row).toContainText('Needs attention')

    await row.click()
    const detail = page.getByRole('dialog').filter({ has: page.getByTestId('events.detail') })
    await expect(detail.getByTestId('events.detail.refused')).toHaveText('Needs attention')
    await detail.getByTestId('events.detail.review').click()
    const sheet = page.getByRole('dialog', { name: 'Pending' })
    await sheet.getByTestId('pending.discard').click()
    await page.getByTestId('ui.confirm.confirm').click()

    // Solved: the event stays open with the server's values, no mark, and the focus inside.
    await expect(sheet).toHaveCount(0, { timeout: 15_000 })
    await expect(detail.getByTestId('events.detail.refused')).toHaveCount(0)
    await expect(detail.getByTestId('events.detail.review')).toHaveCount(0)
    await expect(detail.getByTestId('events.detail.starts')).toContainText('21:00')
    await expect
      .poll(() => detail.evaluate((dialog) => dialog.contains(document.activeElement)))
      .toBe(true)
    await expect(row).not.toContainText('Needs attention')
  })

  test("a refused change is discarded and the server's version shows again", async ({
    page,
    context,
  }) => {
    await signIn(page, solo)
    await refuseEventChange(page, tripId, eventId)
    const serverDay = page.locator('[data-testid="plan.day"][data-date="2027-03-27"]')
    await expect(serverDay.getByTestId('plan.event')).toHaveCount(0)
    const sheet = await openPendingSheet(page)

    // With no connection the server's version cannot come back: Discard waits.
    await context.setOffline(true)
    await expect(sheet.getByTestId('pending.offline')).toBeVisible()
    await expect(sheet.getByTestId('pending.discard')).toBeDisabled()
    await context.setOffline(false)
    await expect(sheet.getByTestId('pending.discard')).toBeEnabled()

    await sheet.getByTestId('pending.discard').click()
    await expect(page.getByTestId('ui.confirm.confirm')).toBeVisible()
    await page.getByTestId('ui.confirm.confirm').click()

    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15_000 })
    await expect(page.getByTestId('shell.connection')).toHaveCount(0, { timeout: 15_000 })
    await expect(serverDay.getByTestId('plan.event')).toContainText('Night walk')
    await expect(serverDay.getByTestId('plan.event')).toContainText('21:00')
    expect(await onServer()).toEqual({ start: '2027-03-27T21:00', notes: null })
  })
})
