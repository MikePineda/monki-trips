import { expect, type Page } from '@playwright/test'
import type { E2eAccount } from './accounts.ts'

/** Raw Transloco keys would look like `shell.trips.title` or `auth.login.submit`. */
export const RAW_KEY =
  /(?:shell|settings|offline|styleguide|ui|app|update|sync|auth|account|members|activity|trip|plan|events|money|docs|share|today|tasks|emergency|pending)\.[a-zA-Z]+\.[a-zA-Z.]+/

/**
 * Waits until the service worker answers requests. On localhost Angular's
 * worker downloads the whole app before it answers the first one, so on a
 * busy machine a tap right after the page opens waits behind that download.
 * In production the download waits for an idle moment, so nobody sees this.
 * The test's own timeout bounds the wait.
 */
async function serviceWorkerAnswers(page: Page) {
  await page.evaluate(async () => {
    if (!(await navigator.serviceWorker?.getRegistration())) return
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
      )
    }
    await fetch('/api/v1/config')
  })
}

/**
 * Signs the account in through the real form and waits for the destination:
 * `/trips`, or the `returnUrl` the login page was opened with.
 */
export async function signIn(page: Page, account: E2eAccount, destination = /\/trips$/) {
  if (!/\/login(\?|$)/.test(page.url())) {
    await page.goto('/login')
  }
  await page.getByTestId('auth.login.email').fill(account.email)
  await page.getByTestId('auth.login.password').fill(account.password)
  await serviceWorkerAnswers(page)
  await page.getByTestId('auth.login.submit').click()
  await expect(page).toHaveURL(destination)
}

/** Signs out from Settings and waits for the sign-in page. */
export async function signOut(page: Page) {
  await page.goto('/settings')
  await page.getByTestId('account.signOut').click()
  await expect(page).toHaveURL(/\/login$/)
}
