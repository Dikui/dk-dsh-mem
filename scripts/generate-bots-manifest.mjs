#!/usr/bin/env node
/**
 * Deterministic generator/checker for the standalone Bots install manifest.
 *
 *   node scripts/generate-bots-manifest.mjs          # write bots-memory.json
 *   node scripts/generate-bots-manifest.mjs --check  # exit 1 when stale
 *
 * Starting at `bots.js`, walks every static/dynamic ESM import and rejects
 * anything that is not a relative file or a Node builtin (`node:*`). The
 * resulting `files` map is sorted by path and stores lowercase SHA-256 hex
 * digests of each runtime JS dependency, including the entry itself.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

export const REPO_ROOT = resolve(SCRIPT_DIR, '..')
export const MANIFEST_FILE = 'bots-memory.json'
export const MANIFEST_PROTOCOL = 'dsh-memory-engine/v1'
export const ENTRY_FILE = 'bots.js'

const IMPORT_PATTERNS = [
  // import x from '...' / import { a, b } from '...' / import '...'
  /^[ \t]*import\s+(?:[\s\S]*?\bfrom\s+)?['"]([^'"]+)['"]/gm,
  // export { a } from '...' / export * from '...' / export * as ns from '...'
  /^[ \t]*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/gm,
  // import('...')
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

/**
 * Extract module specifiers from ESM source in first-seen order.
 * @param {string} source
 * @returns {string[]}
 */
export function extractImportSpecifiers(source) {
  const seen = new Set()
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(source)) !== null) {
      seen.add(match[1])
    }
  }
  return [...seen]
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function isRelativeSpecifier(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../')
}

function toPosixRelative(rootDir, absolutePath) {
  return relative(rootDir, absolutePath).split(sep).join('/')
}

function sha256File(absolutePath) {
  return createHash('sha256').update(readFileSync(absolutePath)).digest('hex')
}

/**
 * Walk the Bots runtime dependency graph from `entry`.
 * @param {{ rootDir?: string, entry?: string }} [options]
 * @returns {Map<string, string>} repo-relative POSIX path -> absolute path
 */
export function collectBotsRuntimeFiles({ rootDir = REPO_ROOT, entry = ENTRY_FILE } = {}) {
  const root = resolve(rootDir)
  const files = new Map()
  const pending = [entry]

  while (pending.length > 0) {
    const rel = pending.shift()
    if (files.has(rel)) continue

    const abs = resolve(root, rel)
    const relFromRoot = toPosixRelative(root, abs)
    if (relFromRoot.startsWith('../') || relFromRoot === '..' || isAbsolute(relFromRoot)) {
      throw new Error(`Runtime dependency escapes repository root: ${rel}`)
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`Missing runtime dependency: ${rel}`)
    }

    const source = readFileSync(abs, 'utf8')
    files.set(relFromRoot, abs)

    for (const specifier of extractImportSpecifiers(source)) {
      if (specifier.startsWith('node:')) {
        if (!isBuiltin(specifier)) {
          throw new Error(`${relFromRoot}: unknown Node builtin import "${specifier}"`)
        }
        continue
      }
      if (!isRelativeSpecifier(specifier)) {
        throw new Error(
          `${relFromRoot}: unsupported import "${specifier}" (only relative ESM imports and node:* builtins are allowed)`,
        )
      }
      const depAbs = resolve(dirname(abs), specifier)
      const depRel = toPosixRelative(root, depAbs)
      if (depRel.startsWith('../') || depRel === '..' || isAbsolute(depRel)) {
        throw new Error(`${relFromRoot}: relative import "${specifier}" escapes repository root`)
      }
      if (!files.has(depRel)) pending.push(depRel)
    }
  }

  return files
}

/**
 * Build the manifest object with keys in the documented order and `files`
 * sorted by path.
 * @param {{ rootDir?: string }} [options]
 * @returns {{ protocol: string, id: string, version: string, entry: string, files: Record<string, string> }}
 */
export function buildBotsManifest({ rootDir = REPO_ROOT } = {}) {
  const root = resolve(rootDir)
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (typeof pkg.name !== 'string' || pkg.name.trim() === '') {
    throw new Error('package.json requires a non-empty name')
  }
  if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    throw new Error('package.json requires a non-empty version')
  }

  const runtimeFiles = collectBotsRuntimeFiles({ rootDir: root, entry: ENTRY_FILE })
  const sortedPaths = [...runtimeFiles.keys()].sort(compareCodeUnits)
  const files = {}
  for (const rel of sortedPaths) {
    files[rel] = sha256File(runtimeFiles.get(rel))
  }

  return {
    protocol: MANIFEST_PROTOCOL,
    id: pkg.name,
    version: pkg.version,
    entry: ENTRY_FILE,
    files,
  }
}

/**
 * Render the manifest deterministically (2-space JSON + trailing newline).
 * @param {ReturnType<typeof buildBotsManifest>} manifest
 * @returns {string}
 */
export function renderBotsManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function main(argv) {
  const args = argv.slice(2)
  const unknown = args.filter((arg) => arg !== '--check')
  if (unknown.length > 0) {
    console.error(`Unknown argument(s): ${unknown.join(' ')}\nUsage: node scripts/generate-bots-manifest.mjs [--check]`)
    process.exitCode = 2
    return
  }

  const manifest = buildBotsManifest()
  const rendered = renderBotsManifest(manifest)
  const target = join(REPO_ROOT, MANIFEST_FILE)
  const count = Object.keys(manifest.files).length

  if (args.includes('--check')) {
    const current = existsSync(target) ? readFileSync(target, 'utf8') : null
    if (current !== rendered) {
      console.error(`${MANIFEST_FILE} is missing or out of date. Run: npm run manifest:bots`)
      process.exitCode = 1
      return
    }
    console.log(`${MANIFEST_FILE} is up to date (${count} runtime files)`)
    return
  }

  writeFileSync(target, rendered)
  console.log(`Wrote ${MANIFEST_FILE} (${count} runtime files)`)
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main(process.argv)
}
