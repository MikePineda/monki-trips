import { expect, test } from '../fixtures.ts'

test.describe('J00 smoke', () => {
  test('the app shell loads and an anonymous visitor is sent to sign in', async ({ page }) => {
    await page.goto('/trips')

    await expect(page).toHaveURL(/\/login\?returnUrl=%2Ftrips$/)
    await expect(page.getByTestId('shell.name')).toHaveText('monki trips')
    await expect(page.getByTestId('auth.login.submit')).toBeVisible()
  })

  test('a signed-out page asks the server for no sync', async ({ page }) => {
    const syncRequests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('/sync/')) syncRequests.push(request.url())
    })
    const sessionAnswer = page.waitForResponse((response) => response.url().endsWith('/auth/me'))
    await page.goto('/login')
    await expect(page.getByTestId('auth.login.submit')).toBeVisible()
    expect((await sessionAnswer).status()).toBe(401)

    // Coming back to the app is what makes a signed-in one sync.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.waitForLoadState('networkidle')

    expect(syncRequests).toEqual([])
  })

  test('hashed scripts and fonts are cached for good, the files that pick the build never', async ({
    request,
  }) => {
    const cacheControl = async (path: string) => {
      const response = await request.get(path)
      expect(response.status(), path).toBe(200)
      return response.headers()['cache-control']
    }
    const worker = (await (await request.get('/ngsw.json')).json()) as {
      assetGroups: { name: string; installMode: string; urls: string[] }[]
    }
    const app = worker.assetGroups.find((group) => group.name === 'app')!
    const chunks = app.urls.filter((url) => /^\/chunk-.*[_-].*\.js$/.test(url))
    const fonts = app.urls.filter((url) => url.endsWith('.woff2'))

    // The worker downloads the five fonts and the pdf.js worker on install, and never MapLibre.
    expect(app.installMode).toBe('prefetch')
    expect(fonts).toHaveLength(5)
    expect(app.urls.some((url) => /^\/worker-.*\.js$/.test(url))).toBe(true)
    expect(app.urls.filter((url) => url.includes('maplibre'))).toEqual([])

    const immutable = 'public, max-age=31536000, immutable'
    expect(chunks.length).toBeGreaterThan(0)
    const withCapital = chunks.find((url) => /[_-][^/]*[A-Z]|[A-Z][^/]*[_-]/.test(url.slice(7)))!
    expect(await cacheControl(withCapital)).toBe(immutable)
    for (const font of fonts) {
      expect(await cacheControl(font)).toBe(immutable)
    }
    for (const path of ['/index.html', '/login', '/ngsw.json', '/sw.js', '/ngsw-worker.js']) {
      expect(await cacheControl(path), path).toBe('no-cache')
    }
    expect(await cacheControl('/icons/icon-maskable-192.png')).toBe('public, max-age=3600')
  })

  test('/api/health answers 200 JSON with version and sha', async ({ request }) => {
    const response = await request.get('/api/health')

    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('application/json')
    const body = await response.json()
    expect(body).toMatchObject({ status: 'ok', checks: { db: { status: 'ok' } } })
    expect(typeof body.version).toBe('string')
    expect(typeof body.sha).toBe('string')
  })

  test('the guard records a request to a public host', async ({ page, blockedRequests }) => {
    await page.goto('/login')
    await page.evaluate(() => fetch('https://example.com/').catch(() => undefined))

    expect(blockedRequests).toEqual(['https://example.com/'])
    // Expected here on purpose: empty the list so afterEach does not fail this test.
    blockedRequests.length = 0
  })
})
