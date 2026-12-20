import { expect, type Locator, type Page } from '@playwright/test'

/**
 * A local time that never happened: the clocks of this zone jumped from
 * 02:00 to 03:00 that night. The form lets it through and the server
 * refuses it, so the refusal of these journeys is the real one.
 */
export const SKIPPED_TIME = { date: '2027-03-28', time: '02:30', tz: 'Europe/Madrid' } as const

/**
 * Moves an event to SKIPPED_TIME through the app and waits until the server
 * has refused it. `notes` written in the same save are refused along.
 */
export async function refuseEventChange(
  page: Page,
  tripId: string,
  eventId: string,
  notes?: string
): Promise<void> {
  await page.goto(`/t/${tripId}/plan/e/${eventId}`)
  await page.getByRole('dialog').getByTestId('events.detail.edit').click()
  const form = page.getByRole('dialog')
  await form.getByTestId('events.form.startTz').selectOption(SKIPPED_TIME.tz)
  await form.getByTestId('events.form.startDate').fill(SKIPPED_TIME.date)
  await form.getByTestId('events.form.startTime').fill(SKIPPED_TIME.time)
  if (notes !== undefined) {
    await form.getByTestId('events.form.notes').fill(notes)
  }
  await form.getByTestId('events.form.submit').click()
  await expect(page.locator('[data-testid="shell.connection"][data-state="failed"]')).toHaveCount(
    1,
    { timeout: 15_000 }
  )
  // The event's own sheet may still be open over the header.
  await page.goto(`/t/${tripId}/plan`)
  await expect(page.getByTestId('shell.connection.resolve')).toBeVisible()
}

/** Opens the "Pending" sheet from the header's indicator. */
export async function openPendingSheet(page: Page): Promise<Locator> {
  await page.getByTestId('shell.connection.resolve').click()
  const sheet = page.getByRole('dialog', { name: 'Pending' })
  await expect(sheet).toBeVisible()
  return sheet
}
