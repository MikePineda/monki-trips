/**
 * Cache-Control policy for the files the API serves from `public/` (the
 * Angular build in production).
 *
 * The PWA trap this guards against: if a browser or a CDN caches the service
 * worker, its manifest or index.html, installed apps stay pinned to an old
 * build. Those files always revalidate; content-hashed bundles are cached
 * forever.
 */

const NO_CACHE = { 'Cache-Control': 'no-cache', 'CDN-Cache-Control': 'no-store' }
const IMMUTABLE = { 'Cache-Control': 'public, max-age=31536000, immutable' }
const SHORT_LIVED = { 'Cache-Control': 'public, max-age=3600' }

/** Files that decide which build a client runs. */
const ALWAYS_REVALIDATE = new Set([
  'index.html',
  'ngsw-worker.js',
  'ngsw.json',
  'sw.js',
  'manifest.webmanifest',
  'safety-worker.js',
  'worker-basic.min.js',
])

/**
 * Where Angular's build writes the files it hashes: the root and `media/`.
 * Everything else (`icons/`, `stamps/`…) is copied from the web app's
 * `public/` under the name it has there, so no name makes it immutable.
 */
const BUNDLER_FOLDER = /^(?:media\/)?[^/]+$/

/**
 * Angular's output hashing, `name-XXXXXXXX.ext`: always eight characters.
 * Entry files, styles and media use capitals and the digits 2 to 7
 * (`main-SKJHZDS5.js`). Lazy chunks use the URL-safe base64 alphabet, so
 * `_` and `-` are part of the hash, at either end too
 * (`chunk-CtV_29Zq.js`, `chunk--2w-atwU.js`).
 *
 * A wrong `immutable` cannot be taken back from a phone, a short-lived hash
 * only costs a revalidation: a capital is required (a capital or a digit in
 * a `chunk-`, a name only the bundler gives), so `icon-maskable.png` and
 * `app-icon-192.png` are never taken for a hash.
 */
const ASSET_HASH = /-(?=[2-7]*[A-Z])[A-Z2-7]{8}\.[a-z0-9]+$/
const CHUNK_HASH = /^chunk-(?=[a-z_-]*[A-Z0-9])[A-Za-z0-9_-]{8}\.js$/

/**
 * Returns the caching headers for a file, given its path relative to the
 * public directory.
 */
export function cacheHeadersFor(relativePath: string): Record<string, string> {
  const path = relativePath.replaceAll('\\', '/').replace(/^\/+/, '')
  const fileName = path.split('/').at(-1) ?? path

  if (ALWAYS_REVALIDATE.has(fileName) || path.startsWith('i18n/')) {
    return { ...NO_CACHE }
  }
  if (BUNDLER_FOLDER.test(path) && (ASSET_HASH.test(fileName) || CHUNK_HASH.test(fileName))) {
    return { ...IMMUTABLE }
  }
  return { ...SHORT_LIVED }
}
