import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

/**
 * Layer and style rules:
 * - domain/ is pure TypeScript: no Angular, no RxJS, nothing outside domain/
 *   except the pure packages in DOMAIN_PACKAGES;
 * - only core/api/ talks to Tuyau (@tuyau/core and the API registry);
 * - the startup bundle holds no sync engine: what main.ts imports eagerly
 *   never reaches the sync loop, the outbox, Dexie or uuid;
 * - colours are tokens: no hex literal anywhere but src/styles.css, the
 *   web manifest, the mascot artwork (its colours are its own) and the
 *   test-only alternative theme;
 * - fonts are self-hosted: no Google Fonts host anywhere;
 * - features never style: outside shared/ui a template composes mk-*
 *   components and the layout primitives only (no raw button/input, no
 *   inline style, no Tailwind utility, no component styles), so a redesign
 *   touches tokens, shared/ui and the asset folders only.
 */
const webRoot = process.cwd()
const appRoot = join(webRoot, 'src/app')

const DOMAIN_PACKAGES = ['@monkitrips/shared']

/** Files (or folders, with a trailing slash) that may hold raw colours. */
const HEX_ALLOWED = [
  'src/styles.css',
  'public/manifest.webmanifest',
  'public/mascot/',
  'src/testing/theme-alt.css',
]

/** Where a template may carry only mk-* components and layout primitives. */
const FEATURE_LAYERS = ['features/', 'layouts/', 'app.ts']

/** Tailwind utilities that carry a colour, a radius, a shadow, a border or a font. */
const STYLE_UTILITY =
  /^(?:bg|text|border|divide|ring|outline|fill|stroke|shadow|rounded|font|tracking|leading|decoration|accent|caret|placeholder)(?:-|$)/

interface SourceFile {
  path: string
  rel: string
  imports: string[]
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const IMPORT =
  /(?:import|export)\s[^'"`]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

const sources: SourceFile[] = walk(appRoot)
  .filter((path) => path.endsWith('.ts') && !path.endsWith('.spec.ts'))
  .map((path) => {
    const text = readFileSync(path, 'utf8')
    const imports = [...text.matchAll(IMPORT)].map((match) => match[1] ?? match[2])
    return { path, rel: relative(appRoot, path).split(sep).join('/'), imports }
  })

/** For relative imports, the target path relative to src/app ('' for packages). */
function target(file: SourceFile, specifier: string): string {
  if (!specifier.startsWith('.')) {
    return ''
  }
  return relative(appRoot, resolve(dirname(file.path), specifier))
    .split(sep)
    .join('/')
}

function violations(predicate: (file: SourceFile, specifier: string) => boolean): string[] {
  return sources.flatMap((file) =>
    file.imports
      .filter((specifier) => predicate(file, specifier))
      .map((specifier) => `${file.rel} -> ${specifier}`)
  )
}

/** Every shipped web file outside build output: sources, index.html, public/. */
function webFiles(): string[] {
  return [...walk(join(webRoot, 'src')), ...walk(join(webRoot, 'public'))]
    .filter((path) => /\.(ts|html|css|scss|js|json|webmanifest|svg)$/.test(path))
    .filter((path) => !path.endsWith('.spec.ts'))
}

interface Template {
  rel: string
  text: string
}

/** Every template outside shared/ui: inline `template:` strings and .html files. */
function appTemplates(): Template[] {
  return walk(appRoot)
    .filter((path) => !path.endsWith('.spec.ts'))
    .filter((path) => !relative(appRoot, path).split(sep).join('/').startsWith('shared/ui/'))
    .flatMap((path) => {
      const rel = relative(appRoot, path).split(sep).join('/')
      const source = readFileSync(path, 'utf8')
      if (path.endsWith('.html')) {
        return [{ rel, text: source }]
      }
      if (!path.endsWith('.ts')) {
        return []
      }
      return [...source.matchAll(/template:\s*`([\s\S]*?)`/g)].map((match) => ({
        rel,
        text: match[1],
      }))
    })
}

/** Static class tokens of a template (`class="a b"`) plus the names of `[class.x]` bindings. */
function classTokens(text: string): string[] {
  const statics = [...text.matchAll(/\sclass="([^"]*)"/g)].flatMap((match) =>
    match[1].split(/\s+/).filter(Boolean)
  )
  const bindings = [...text.matchAll(/\[class\.([^\]]+)\]/g)].map((match) => match[1])
  return [...statics, ...bindings]
}

describe('architecture', () => {
  it('scans the app sources', () => {
    expect(sources.length).toBeGreaterThan(5)
    expect(sources.some((file) => file.rel.startsWith('domain/'))).toBe(true)
  })

  it('domain imports no Angular and no RxJS', () => {
    const bad = violations(
      (file, specifier) =>
        file.rel.startsWith('domain/') &&
        (specifier.startsWith('@angular/') || specifier.startsWith('rxjs'))
    )
    expect(bad).toEqual([])
  })

  it('domain imports nothing outside domain but pure packages', () => {
    const bad = violations((file, specifier) => {
      if (!file.rel.startsWith('domain/')) {
        return false
      }
      if (!specifier.startsWith('.')) {
        return !DOMAIN_PACKAGES.includes(specifier)
      }
      return !target(file, specifier).startsWith('domain/')
    })
    expect(bad).toEqual([])
  })

  it('only core/api talks to tuyau', () => {
    const bad = violations(
      (file, specifier) =>
        !file.rel.startsWith('core/api/') &&
        (specifier.startsWith('@tuyau/') || specifier.startsWith('@monkitrips/api'))
    )
    expect(bad).toEqual([])
  })

  it('features never import other features', () => {
    const featureOf = (rel: string) => /^features\/([^/]+)\//.exec(rel)?.[1] ?? null
    const bad = violations((file, specifier) => {
      const own = featureOf(file.rel)
      const other = featureOf(`${target(file, specifier)}/`)
      return own !== null && other !== null && other !== own
    })
    expect(bad).toEqual([])
  })

  it('the startup bundle never reaches the sync loop, the outbox, dexie or uuid', () => {
    const EAGER = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^'"`;]*?from\s+['"]([^'"]+)['"]/g
    const eager = new Set<string>()
    const packages = new Set<string>()
    const visit = (path: string) => {
      if (eager.has(path)) {
        return
      }
      eager.add(path)
      for (const [, specifier] of readFileSync(path, 'utf8').matchAll(EAGER)) {
        if (specifier.startsWith('.')) {
          visit(`${resolve(dirname(path), specifier)}.ts`)
        } else {
          packages.add(specifier)
        }
      }
    }
    visit(join(webRoot, 'src/main.ts'))
    const files = [...eager].map((path) => relative(appRoot, path).split(sep).join('/'))

    expect(files).toContain('core/session/session.store.ts')
    expect(packages).toContain('@angular/router')
    for (const lazy of ['sync.service', 'outbox.store', 'db']) {
      expect(files).not.toContain(`core/offline/${lazy}.ts`)
    }
    expect(packages).not.toContain('dexie')
    expect(packages).not.toContain('uuid')
  })

  it('only core/offline imports dexie', () => {
    const bad = violations(
      (file, specifier) => !file.rel.startsWith('core/offline/') && specifier === 'dexie'
    )
    expect(bad).toEqual([])
  })

  it('dexie stays out of the initial bundle: only db.ts imports it statically, db.ts only by type', () => {
    const staticValueImport = /^import\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm
    const bad = sources.flatMap((file) =>
      [...readFileSync(file.path, 'utf8').matchAll(staticValueImport)]
        .map((match) => match[1])
        .filter(
          (specifier) =>
            (specifier === 'dexie' && file.rel !== 'core/offline/db.ts') ||
            target(file, specifier) === 'core/offline/db'
        )
        .map((specifier) => `${file.rel} -> ${specifier}`)
    )
    expect(bad).toEqual([])
  })

  it('fakes live in src/testing, not next to the production tokens', () => {
    const offenders = sources
      .filter((file) =>
        /\bclass Fake[A-Z]|\bfunction fake[A-Z]|\bFAKE_[A-Z_]+\s*[:=]/.test(
          readFileSync(file.path, 'utf8')
        )
      )
      .map((file) => file.rel)
    expect(offenders).toEqual([])
  })

  it('ui-kit components give the ui scope to their own view only (viewProviders)', () => {
    const leaking = /\bproviders:\s*\[[^\]]*provideUiI18n\(/
    const offenders = sources
      .filter((file) => file.rel.startsWith('shared/ui/'))
      .filter((file) => leaking.test(readFileSync(file.path, 'utf8')))
      .map((file) => file.rel)
    expect(offenders).toEqual([])
  })

  it('no hex colour outside styles.css and the manifest', () => {
    const hex = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/
    const offenders = webFiles()
      .map((path) => relative(webRoot, path).split(sep).join('/'))
      .filter((rel) => !HEX_ALLOWED.some((allowed) => rel === allowed || rel.startsWith(allowed)))
      .filter((rel) => hex.test(readFileSync(join(webRoot, rel), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('no google fonts host anywhere', () => {
    const offenders = webFiles()
      .filter((path) => /fonts\.(googleapis|gstatic)\.com/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(webRoot, path))
    expect(offenders).toEqual([])
  })

  it('feature templates use only mk components and layout primitives', () => {
    const offenders: string[] = []
    for (const { rel, text } of appTemplates()) {
      if (!FEATURE_LAYERS.some((layer) => rel.startsWith(layer))) {
        continue
      }
      for (const match of text.matchAll(/<button\b([^>]*)>/g)) {
        if (!/\bmk-(?:button|icon-button|fab)\b/.test(match[1])) {
          offenders.push(`${rel}: raw <button>`)
        }
      }
      for (const match of text.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
        if (!/\bmkInput\b/.test(match[2])) {
          offenders.push(`${rel}: raw <${match[1]}>`)
        }
      }
      if (/\sstyle="|\[style/.test(text)) {
        offenders.push(`${rel}: inline style`)
      }
      for (const token of classTokens(text)) {
        if (!token.startsWith('mk-')) {
          offenders.push(`${rel}: class ${token}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('features and layouts carry no component styles', () => {
    const offenders = sources
      .filter((file) => FEATURE_LAYERS.some((layer) => file.rel.startsWith(layer)))
      .filter((file) => /\b(?:styles|styleUrl|styleUrls)\s*:/.test(readFileSync(file.path, 'utf8')))
      .map((file) => file.rel)
    expect(offenders).toEqual([])
  })

  it('no colour or radius utilities outside shared/ui', () => {
    const offenders = appTemplates().flatMap(({ rel, text }) =>
      classTokens(text)
        .filter((token) => STYLE_UTILITY.test(token))
        .map((token) => `${rel}: ${token}`)
    )
    expect(offenders).toEqual([])
  })
})
