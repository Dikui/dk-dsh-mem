/**
 * Workspace & explicit scope resolution + isolated storage paths for dk-dsh-mem.
 * Pure Node built-ins only; zero runtime dependencies.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

const SAFE_RAW_SCOPE_RE = /^[a-zA-Z0-9._:-]{1,128}$/
const SAFE_FS_SCOPE_RE = /^[a-zA-Z0-9._-]{1,128}$/

function codedError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

/**
 * Resolve root storage directory for dk-dsh-mem from plugin config, env, or DSH profileContext.
 * @param {any} ctx
 * @param {{ dataDir?: string }} [config]
 * @returns {string}
 */
export function resolveDataDir(ctx, config = {}) {
  let raw = ''
  if (typeof config?.dataDir === 'string' && config.dataDir.trim()) {
    raw = config.dataDir.trim()
  } else if (typeof process.env.DK_DSH_MEM_DIR === 'string' && process.env.DK_DSH_MEM_DIR.trim()) {
    raw = process.env.DK_DSH_MEM_DIR.trim()
  } else {
    const profileDir = ctx?.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
    if (typeof profileDir === 'string' && profileDir.trim()) {
      raw = join(profileDir.trim(), 'dk-dsh-mem')
    }
  }

  if (!raw) {
    throw codedError(
      'MISSING_DATA_DIR',
      'dk-dsh-mem requires config.dataDir, DK_DSH_MEM_DIR, profileContext.dir, or DSH_PROFILE_DIR',
    )
  }

  const dir = resolve(raw)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/**
 * Validate a raw scope identifier without path traversal characters.
 * @param {string} scopeKey
 * @returns {string}
 */
export function validateScopeKey(scopeKey) {
  if (typeof scopeKey !== 'string') {
    throw codedError('INVALID_SCOPE_KEY', 'Scope key must be a string')
  }
  const trimmed = scopeKey.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('.') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    !SAFE_RAW_SCOPE_RE.test(trimmed)
  ) {
    throw codedError('INVALID_SCOPE_KEY', `Invalid scope key: ${scopeKey}`)
  }
  return trimmed
}

/**
 * Normalize an external scopeId (such as "bot:main-bot") into a portable filesystem-safe key.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeScopeId(raw) {
  const valid = validateScopeKey(raw)
  const normalized = valid.replaceAll(':', '__')
  if (!SAFE_FS_SCOPE_RE.test(normalized) || normalized.startsWith('.')) {
    throw codedError('INVALID_SCOPE_KEY', `Invalid normalized scope key: ${raw}`)
  }
  return normalized
}

/**
 * Walk upward from cwd to find the nearest directory containing a .git file or folder.
 * Works for both standard git repositories and git worktrees.
 * @param {string} cwd
 * @returns {string}
 */
export function findProjectRoot(cwd) {
  const start = resolve(String(cwd))
  let current = start
  while (true) {
    try {
      if (existsSync(join(current, '.git'))) {
        return current
      }
    } catch {
      // Ignore permission errors while probing ancestor directories
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

/**
 * Resolve deterministic memory/history scope from explicit scopeId, session cwd, or global fallback.
 * @param {string} _dataDir
 * @param {any} [session]
 * @param {string} [explicitScopeId]
 * @returns {{ scopeKey: string, label: string, rootPath: string | null }}
 */
export function resolveScopeForSession(_dataDir, session, explicitScopeId) {
  if (typeof explicitScopeId === 'string' && explicitScopeId.trim()) {
    const label = explicitScopeId.trim()
    return {
      scopeKey: normalizeScopeId(label),
      label,
      rootPath: null,
    }
  }

  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim()) {
    const rootPath = findProjectRoot(cwd.trim())
    const rawBase = basename(rootPath)
    const slug =
      rawBase
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'workspace'
    const hash = createHash('sha256').update(rootPath).digest('hex').slice(0, 8)
    return {
      scopeKey: `${slug}-${hash}`,
      label: rawBase || rootPath,
      rootPath,
    }
  }

  return {
    scopeKey: 'global',
    label: 'global',
    rootPath: null,
  }
}

/**
 * Return `<dataDir>/scopes/<scopeKey>/memory`, enforcing containment inside `<dataDir>/scopes`.
 * @param {string} dataDir
 * @param {string} scopeKey
 * @returns {string}
 */
export function scopeMemoryDir(dataDir, scopeKey) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw codedError('MISSING_DATA_DIR', 'Missing data directory')
  }
  const safeScopeKey = normalizeScopeId(scopeKey)
  const scopesRoot = resolve(dataDir, 'scopes')
  const memoryDir = resolve(scopesRoot, safeScopeKey, 'memory')
  if (!memoryDir.startsWith(scopesRoot + sep)) {
    throw codedError('INVALID_SCOPE_KEY', 'Scope memory directory escapes root')
  }
  return memoryDir
}

/**
 * Resolve either an explicit isolated `storageDir` (for Private Bots / external hosts)
 * or fall back to the default `<dataDir>/scopes/<scopeKey>/memory`.
 * @param {string} dataDir
 * @param {string} scopeKey
 * @param {string | null | undefined} [storageDir]
 * @returns {string}
 */
export function resolveScopeMemoryDir(dataDir, scopeKey, storageDir) {
  if (typeof storageDir === 'string' && storageDir.trim()) {
    const raw = storageDir.trim()
    if (raw.includes('\0')) {
      throw codedError('INVALID_SCOPE_KEY', 'Invalid storage directory')
    }
    return resolve(raw)
  }
  return scopeMemoryDir(dataDir, scopeKey)
}

/**
 * Persist `.scope.json` metadata when initializing or touching a scope directory.
 * @param {string} dataDir
 * @param {{ scopeKey: string, label?: string, rootPath?: string | null }} scope
 * @returns {string} scope base directory `<dataDir>/scopes/<scopeKey>`
 */
export function ensureScopeMeta(dataDir, scope) {
  const safeScopeKey = normalizeScopeId(scope?.scopeKey)
  const scopesRoot = resolve(dataDir, 'scopes')
  const scopeDir = resolve(scopesRoot, safeScopeKey)
  if (!scopeDir.startsWith(scopesRoot + sep)) {
    throw codedError('INVALID_SCOPE_KEY', 'Scope directory escapes root')
  }
  mkdirSync(scopeDir, { recursive: true, mode: 0o700 })
  const metaPath = join(scopeDir, '.scope.json')
  const payload = {
    scopeKey: safeScopeKey,
    label: typeof scope?.label === 'string' && scope.label ? scope.label : safeScopeKey,
    rootPath: typeof scope?.rootPath === 'string' && scope.rootPath ? scope.rootPath : null,
    updatedAt: new Date().toISOString(),
  }
  try {
    if (existsSync(metaPath)) {
      const existing = JSON.parse(readFileSync(metaPath, 'utf8'))
      if (existing.label === payload.label && existing.rootPath === payload.rootPath) {
        return scopeDir
      }
    }
  } catch {
    // Overwrite unreadable .scope.json cleanly
  }
  writeFileSync(metaPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return scopeDir
}

/**
 * List all initialized scopes under `<dataDir>/scopes`.
 * @param {string} dataDir
 */
export function listScopes(dataDir) {
  const scopesRoot = resolve(dataDir, 'scopes')
  let entries
  try {
    entries = readdirSync(scopesRoot, { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }

  const scopes = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    let safeKey
    try {
      safeKey = normalizeScopeId(entry.name)
    } catch {
      continue
    }
    const scopeDir = join(scopesRoot, safeKey)
    let label = safeKey
    let rootPath = null
    let updatedAt = null
    try {
      const parsed = JSON.parse(readFileSync(join(scopeDir, '.scope.json'), 'utf8'))
      if (typeof parsed?.label === 'string' && parsed.label) label = parsed.label
      if (typeof parsed?.rootPath === 'string') rootPath = parsed.rootPath
      if (typeof parsed?.updatedAt === 'string') updatedAt = parsed.updatedAt
    } catch {
      // Fall back to directory name when .scope.json is missing
    }

    let memoryCount = 0
    try {
      for (const f of readdirSync(join(scopeDir, 'memory'), { withFileTypes: true })) {
        if (!f.isFile()) continue
        const low = f.name.toLowerCase()
        if (low.endsWith('.md') && low !== 'memory.md' && low !== 'index.md' && !f.name.startsWith('.')) {
          memoryCount++
        }
      }
    } catch {
      // Memory directory may not exist yet
    }

    let lastConsolidatedAt = null
    try {
      const memMeta = JSON.parse(readFileSync(join(scopeDir, 'memory', '.memory-meta.json'), 'utf8'))
      if (typeof memMeta?.lastConsolidatedAt === 'number' && Number.isFinite(memMeta.lastConsolidatedAt)) {
        lastConsolidatedAt = memMeta.lastConsolidatedAt
      }
    } catch {
      // No meta yet
    }

    scopes.push({
      scopeKey: safeKey,
      label,
      rootPath,
      updatedAt,
      memoryCount,
      lastConsolidatedAt,
    })
  }

  scopes.sort((a, b) => a.scopeKey.localeCompare(b.scopeKey))
  return scopes
}

/**
 * Identify ephemeral subagent sessions so memory/history hooks never pollute main scopes.
 * @param {any} session
 * @returns {boolean}
 */
export function isSubagentSession(session) {
  return session?.header?.origin === 'subagent'
}
