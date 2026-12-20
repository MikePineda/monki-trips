import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { cacheHeadersFor } from '#services/static_cache_policy'

const NO_CACHE = { 'Cache-Control': 'no-cache', 'CDN-Cache-Control': 'no-store' }
const IMMUTABLE = { 'Cache-Control': 'public, max-age=31536000, immutable' }
const SHORT_LIVED = { 'Cache-Control': 'public, max-age=3600' }

const WEB_PUBLIC = fileURLToPath(new URL('../../../web/public', import.meta.url))
const WEB_BUILD = fileURLToPath(new URL('../../../web/dist/web/browser', import.meta.url))
/** Every file under `root`, as the path the API serves it at. */
function servedPaths(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
}

/**
 * What the web app's bundler wrote, when a production build is on this
 * machine: its scripts and styles at the root and what it emits in media/.
 * The gate may be building meanwhile, so a missing folder is an empty one.
 */
function bundledPaths(): string[] {
  const list = (folder: string) => {
    try {
      return readdirSync(join(WEB_BUILD, folder)).map((name) => join(folder, name))
    } catch {
      return []
    }
  }
  const copied = new Set(servedPaths(WEB_PUBLIC))
  const root = list('').filter((name) => /\.(js|css)$/.test(name) && !copied.has(name))
  // A development build hashes nothing.
  return root.some((name) => /^main-/.test(name)) ? [...root, ...list('media')] : []
}

function isImmutable(path: string): boolean {
  return cacheHeadersFor(path)['Cache-Control'].includes('immutable')
}

test.group('Static cache policy', () => {
  test('{$self} is never cached so a new deploy reaches installed PWAs')
    .with(['index.html', 'ngsw-worker.js', 'ngsw.json', 'sw.js', 'manifest.webmanifest'])
    .run(({ assert }, file) => {
      assert.deepEqual(cacheHeadersFor(file), NO_CACHE)
    })

  test('translation catalogs under /i18n are never cached', ({ assert }) => {
    assert.deepEqual(cacheHeadersFor('i18n/es.json'), NO_CACHE)
    assert.deepEqual(cacheHeadersFor('/i18n/en.json'), NO_CACHE)
  })

  test('{$self} carries a content hash and is cached forever')
    .with([
      'main-HFSQMWGS.js',
      'chunk-7UQ2KXRB.js',
      'chunk-D436evU6.js',
      'chunk-CtV_29Zq.js',
      'chunk-D0a-11u1.js',
      'chunk--2w-atwU.js',
      'chunk-CWKHuyg-.js',
      'chunk-BKPXOqw_.js',
      'styles-5INURTSO.css',
      'media/font-ZK3A2D4Q.woff2',
      'media/ibm-plex-sans-latin-400-normal-ZK3A2D4Q.woff2',
      'media/maplibre-gl-worker-CMQPEC4T.mjs',
    ])
    .run(({ assert }, file) => {
      assert.deepEqual(cacheHeadersFor(file), IMMUTABLE)
    })

  test('{$self} has no hash and gets a short public cache')
    .with([
      'favicon.ico',
      'theme-boot.js',
      'icon-maskable.png',
      'apple-touch-icon.png',
      'icon-192x192.png',
      'icons/icon-192.png',
      'icons/icon-maskable.png',
      'icons/icon-maskable-192.png',
      'ibm-plex-sans-latin-400-normal.woff2',
      'fonts/ibm-plex-sans-latin-400-normal.woff2',
      'media/ibm-plex-sans-latin-400-normal.woff2',
      // Eight characters after a dash, and still a name a person typed.
      'app-icon-192.png',
      'icon-20261220.png',
      'stamps/stamp-PASSPORT.svg',
      'chunk-maskable.js',
      'chunk-up-front.js',
    ])
    .run(({ assert }, file) => {
      assert.deepEqual(cacheHeadersFor(file), SHORT_LIVED)
    })

  test('no file of the web app public folder is ever immutable: their names do not change', ({
    assert,
  }) => {
    const files = servedPaths(WEB_PUBLIC)

    assert.include(files, 'icons/icon-maskable-512.png')
    assert.deepEqual(files.filter(isImmutable), [])
  })

  test('every file the web build hashed is immutable, when a build exists', ({ assert }) => {
    const unhashed = ['ngsw-worker.js', 'safety-worker.js', 'worker-basic.min.js']
    // About one hash in a thousand has no capital and no digit: it could be a word, so it stays short-lived.
    const ambiguous = /^chunk-[a-z_-]{8}\.js$/

    assert.deepEqual(
      bundledPaths().filter(
        (file) => !unhashed.includes(file) && !ambiguous.test(file) && !isImmutable(file)
      ),
      []
    )
  })

  test('windows-style separators are normalised', ({ assert }) => {
    assert.deepEqual(cacheHeadersFor('i18n\\es.json'), NO_CACHE)
  })
})
