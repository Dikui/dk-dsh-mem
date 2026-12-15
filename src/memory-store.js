/**
 * Hardened Claude Code-faithful Markdown file memory store per scope.
 * Pure filesystem + format + guardrails (zero LLM calls, zero external deps).
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ensureScopeMeta, normalizeScopeId, resolveScopeMemoryDir } from './scope.js'

export const MEMORY_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference'])
export const MAX_INDEX_LINES = 200
export const MAX_INDEX_BYTES = 25_000
export const MAX_SCAN_FILES = 200
export const MAX_SELECTED_MEMORIES = 5
export const STALE_AFTER_DAYS = 1
export const DREAM_MIN_HOURS = 24
export const DREAM_MIN_SESSIONS = 5
export const DREAM_MIN_TURNS = 20
export const DREAM_MIN_COMPACTIONS = 3
export const LOCK_STALE_MS = 60 * 60 * 1000
export const MAX_DREAM_BACKUPS = 5
export const INDEX_FILE = 'MEMORY.md'
export const LOCK_FILE = '.consolidation-lock'
export const META_FILE = '.memory-meta.json'
export const ARCHIVE_DIR = '.archive'
export const BACKUP_DIR = '.dream-backup'

const GENERIC_TYPE_FILENAMES = new Set(['user.md', 'feedback.md', 'project.md', 'reference.md'])

const TRUNCATION_NOTICE =
  '[MEMORY.md truncated: exceeded 200-line or 25 KB limit — keep index entries concise]'

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/,
]

function codedError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function compactIsoStamp(ms = Date.now()) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, (m) => m.slice(1))
}

export function slugifyMemoryFile(name, type = 'project') {
  const safeType = MEMORY_TYPES.includes(type) ? type : 'project'
  const rawName = String(name ?? '').trim()
  const asciiSlug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const hasNonAscii = /[^\x00-\x7F]/.test(rawName)
  const hash = createHash('sha256').update(`${safeType}:${rawName}`).digest('hex').slice(0, 8)
  let stemBody = asciiSlug || hash
  if (asciiSlug && (hasNonAscii || asciiSlug.length < 3)) {
    stemBody = `${asciiSlug}_${hash}`
  }
  const stem = `${safeType}_${stemBody}`.slice(0, 76).replace(/_+$/g, '')
  return `${stem}.md`
}

export function isGenericTypeFilename(filename) {
  return GENERIC_TYPE_FILENAMES.has(String(filename ?? '').trim().toLowerCase())
}

export function sanitizeMemoryFile(input) {
  if (typeof input !== 'string') throw codedError('INVALID_FILE', 'Invalid memory filename')
  const trimmed = input.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.startsWith('.')
  ) {
    throw codedError('INVALID_FILE', 'Invalid memory filename')
  }
  const stem = trimmed.toLowerCase().endsWith('.md') ? trimmed.slice(0, -3) : trimmed
  if (!stem || !/^[a-zA-Z0-9_-]{1,96}$/.test(stem)) {
    throw codedError('INVALID_FILE', 'Invalid memory filename')
  }
  const normalized = `${stem.toLowerCase()}.md`
  if (normalized === 'memory.md' || normalized === 'index.md') {
    throw codedError('INVALID_FILE', 'Reserved memory filename')
  }
  return normalized
}

/**
 * Resolve target filename, redirecting generic bare filenames (e.g. "project.md")
 * to descriptive slugified names when creating a new memory file so distinct topics
 * never overwrite each other. Existing generic files on disk update in place.
 */
export function resolveTargetMemoryFile(dataDir, scopeKey, { file, name, type = 'project', storageDir }) {
  if (file !== undefined && file !== null && String(file).trim() !== '') {
    const sanitized = sanitizeMemoryFile(String(file))
    if (isGenericTypeFilename(sanitized)) {
      const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
      if (!existsSync(join(dir, sanitized))) {
        return slugifyMemoryFile(name, type)
      }
    }
    return sanitized
  }
  return slugifyMemoryFile(name, type)
}

export function containsSecret(text) {
  if (typeof text !== 'string' || !text) return false
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

export function atomicWriteFile(targetPath, content) {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failure for temp file
    }
    throw err
  }
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function formatYamlScalar(value) {
  const clean = String(value ?? '').replace(/\r?\n+/g, ' ').trim()
  if (
    !clean ||
    /[:#\[\]{}&*!|>'"%@`]/.test(clean) ||
    /^[-?]/.test(clean) ||
    /^(true|false|null|~|\d+(?:\.\d+)?)$/i.test(clean)
  ) {
    return JSON.stringify(clean)
  }
  return clean
}

function firstNonEmptyLine(text, maxLen = 160) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
  if (!line) return ''
  return line.length <= maxLen ? line : line.slice(0, maxLen - 1) + '…'
}

export function parseFrontmatter(raw, fallbackFile = 'note.md', fallbackModifiedMs = Date.now()) {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/)

  const fields = Object.create(null)
  let hasFrontmatter = false
  let body = normalized

  if (match) {
    const headerLines = match[1].split('\n')
    let parsedCount = 0
    for (const line of headerLines) {
      if (!line.trim() || line.trim().startsWith('#')) continue
      const kv = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*):\s*(.*)$/)
      if (kv) {
        fields[kv[1].toLowerCase()] = unquoteYamlScalar(kv[2])
        parsedCount++
      }
    }
    if (parsedCount > 0) {
      hasFrontmatter = true
      body = match[2] ?? ''
    }
  }

  const content = body.trim()
  const stem = String(fallbackFile || 'note').replace(/\.md$/i, '')
  const name = (fields.name || '').trim() || stem
  const type = MEMORY_TYPES.includes((fields.type || '').toLowerCase())
    ? fields.type.toLowerCase()
    : 'project'
  const description = (fields.description || '').trim() || firstNonEmptyLine(content) || name

  const parsedDate = fields.modified ? Date.parse(fields.modified) : Number.NaN
  const modifiedMs = Number.isFinite(parsedDate) ? parsedDate : fallbackModifiedMs
  const modified = new Date(modifiedMs).toISOString()
  const pinned = String(fields.pinned ?? '').trim().toLowerCase() === 'true'

  return {
    name,
    description,
    type,
    modified,
    modifiedMs,
    pinned,
    content,
    hasFrontmatter,
  }
}

export function serializeMemory({ name, description, type, modified, pinned = false, content }) {
  if (!MEMORY_TYPES.includes(type)) {
    throw codedError('INVALID_TYPE', `Invalid memory type: ${type}`)
  }
  const cleanName = String(name ?? '').replace(/\r?\n+/g, ' ').trim()
  const cleanContent = String(content ?? '').replace(/\r\n/g, '\n').trim()
  if (!cleanName || !cleanContent) {
    throw codedError('INVALID_MEMORY', 'Memory name and content are required')
  }
  const cleanDesc =
    String(description ?? '').replace(/\r?\n+/g, ' ').trim() || firstNonEmptyLine(cleanContent)
  const parsedMs =
    typeof modified === 'number'
      ? (Number.isFinite(modified) ? modified : Number.NaN)
      : modified instanceof Date
        ? modified.getTime()
        : modified != null
          ? Date.parse(String(modified))
          : Number.NaN
  const isoModified = new Date(Number.isFinite(parsedMs) ? parsedMs : Date.now()).toISOString()

  const headerLines = [
    '---',
    `name: ${formatYamlScalar(cleanName)}`,
    `description: ${formatYamlScalar(cleanDesc)}`,
    `type: ${type}`,
    `modified: ${isoModified}`,
    ...(pinned === true ? ['pinned: true'] : []),
    '---',
  ]

  return [
    ...headerLines,
    '',
    cleanContent,
    '',
  ].join('\n')
}

function sliceLineByBytes(line, maxBytes) {
  let out = ''
  let bytes = 0
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

export function truncateEntrypointContent(raw) {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n')
  if (!normalized.trim()) {
    return { content: '', lines: 0, bytes: 0, bodyBytes: 0, truncated: false }
  }

  const allLines = normalized.split('\n')
  while (allLines.length && allLines[allLines.length - 1] === '') {
    allLines.pop()
  }

  const kept = []
  let accBytes = 0
  let truncated = false

  for (let i = 0; i < allLines.length; i++) {
    if (kept.length >= MAX_INDEX_LINES) {
      truncated = true
      break
    }
    const line = allLines[i]
    const sepBytes = kept.length > 0 ? 1 : 0
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (accBytes + sepBytes + lineBytes <= MAX_INDEX_BYTES) {
      kept.push(line)
      accBytes += sepBytes + lineBytes
    } else {
      if (kept.length === 0) {
        kept.push(sliceLineByBytes(line, MAX_INDEX_BYTES))
        accBytes = Buffer.byteLength(kept[0], 'utf8')
      }
      truncated = true
      break
    }
  }

  const bodySlice = kept.join('\n')
  const content = truncated ? `${bodySlice}\n\n${TRUNCATION_NOTICE}` : bodySlice
  return {
    content,
    lines: kept.length,
    bytes: Buffer.byteLength(content, 'utf8'),
    bodyBytes: Buffer.byteLength(bodySlice, 'utf8'),
    truncated,
  }
}

export function buildIndexContent(memories) {
  if (!Array.isArray(memories) || memories.length === 0) return ''
  const sorted = [...memories].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
    if (pinDiff !== 0) return pinDiff
    const diff = (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0)
    return diff !== 0 ? diff : String(a.file).localeCompare(String(b.file))
  })
  return sorted
    .map((m) => {
      const cleanName = String(m.name || m.file).replace(/[\r\n\[\]]+/g, ' ').trim()
      const cleanDesc = String(m.description || '').replace(/\r?\n+/g, ' ').trim()
      const pinTag = m.pinned ? ' [pinned]' : ''
      const entry = cleanDesc
        ? `- [${cleanName}](${m.file})${pinTag} — ${cleanDesc}`
        : `- [${cleanName}](${m.file})${pinTag}`
      return entry.length <= 180 ? entry : entry.slice(0, 179) + '…'
    })
    .join('\n')
}

export function memoryFreshness(modifiedMs, nowMs = Date.now()) {
  const ageDays = Math.floor(Math.max(0, nowMs - modifiedMs) / 86_400_000)
  if (ageDays <= STALE_AFTER_DAYS) {
    return { ageDays, stale: false, warning: '' }
  }
  return {
    ageDays,
    stale: true,
    warning: `This memory is ${ageDays} days old. Memories are point-in-time observations, not live state — verify claims that may have changed before acting on them.`,
  }
}

export function scanMemoryFiles(dataDir, scopeKey, { nowMs = Date.now(), storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }

  const candidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (
      !name.toLowerCase().endsWith('.md') ||
      name.toLowerCase() === 'memory.md' ||
      name.toLowerCase() === 'index.md' ||
      name.startsWith('.')
    ) {
      continue
    }
    const filePath = join(dir, name)
    const st = statSync(filePath)
    candidates.push({ file: name, filePath, mtimeMs: st.mtimeMs })
  }

  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.file.localeCompare(b.file))
  const bounded = candidates.slice(0, MAX_SCAN_FILES)

  const memories = bounded.map(({ file, filePath, mtimeMs }) => {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = parseFrontmatter(raw, file, mtimeMs)
    const freshness = memoryFreshness(parsed.modifiedMs, nowMs)
    return {
      file,
      name: parsed.name,
      description: parsed.description,
      type: parsed.type,
      modified: parsed.modified,
      modifiedMs: parsed.modifiedMs,
      pinned: parsed.pinned,
      ageDays: freshness.ageDays,
      stale: freshness.stale,
      staleWarning: freshness.warning,
      content: parsed.content,
    }
  })

  memories.sort(
    (a, b) =>
      (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
      (b.modifiedMs - a.modifiedMs) ||
      a.file.localeCompare(b.file),
  )
  return memories
}

export function readMemoryFile(dataDir, scopeKey, file, { nowMs = Date.now(), storageDir } = {}) {
  const filename = sanitizeMemoryFile(file)
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const filePath = join(dir, filename)
  let st
  try {
    st = statSync(filePath)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  const raw = readFileSync(filePath, 'utf8')
  const parsed = parseFrontmatter(raw, filename, st.mtimeMs)
  const freshness = memoryFreshness(parsed.modifiedMs, nowMs)
  return {
    file: filename,
    name: parsed.name,
    description: parsed.description,
    type: parsed.type,
    modified: parsed.modified,
    modifiedMs: parsed.modifiedMs,
    pinned: parsed.pinned,
    ageDays: freshness.ageDays,
    stale: freshness.stale,
    staleWarning: freshness.warning,
    content: parsed.content,
  }
}

export function rebuildIndex(dataDir, scopeKey, { nowMs = Date.now(), storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const memories = scanMemoryFiles(dataDir, scopeKey, { nowMs, storageDir })
  const rawIndex = buildIndexContent(memories)
  const truncated = truncateEntrypointContent(rawIndex)
  const indexPath = join(dir, INDEX_FILE)
  if (!rawIndex) {
    if (existsSync(indexPath)) {
      atomicWriteFile(indexPath, '')
    }
    return truncated
  }
  atomicWriteFile(indexPath, truncated.content ? `${truncated.content}\n` : '')
  return truncated
}

export function readMemoryIndex(dataDir, scopeKey, { storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const indexPath = join(dir, INDEX_FILE)
  try {
    const raw = readFileSync(indexPath, 'utf8')
    return truncateEntrypointContent(raw)
  } catch (err) {
    if (err.code === 'ENOENT') return truncateEntrypointContent('')
    throw err
  }
}

export function writeMemoryFile(
  dataDir,
  scopeKey,
  { file, name, description, type = 'project', content, modified, pinned },
  { nowMs = Date.now(), label, rootPath, storageDir, protectPinned = false, extraSecretCheck } = {},
) {
  const combined = `${name ?? ''}\n${description ?? ''}\n${content ?? ''}`
  if (containsSecret(combined) || (typeof extraSecretCheck === 'function' && extraSecretCheck(combined) === true)) {
    throw codedError('SECRET_DETECTED', 'Refusing to store secrets or credentials in memory')
  }
  const filename = resolveTargetMemoryFile(dataDir, scopeKey, { file, name, type, storageDir })
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const targetPath = join(dir, filename)
  let existingPinned = false
  if (existsSync(targetPath)) {
    try {
      const existingParsed = parseFrontmatter(readFileSync(targetPath, 'utf8'), filename)
      existingPinned = existingParsed.pinned === true
    } catch {
      existingPinned = false
    }
  }
  if (existingPinned && protectPinned) {
    throw codedError('PINNED_MEMORY', `Refusing to modify pinned memory file: ${filename}`)
  }
  const nextPinned = pinned === undefined ? existingPinned : Boolean(pinned)
  const isoModified =
    modified !== undefined && modified !== null
      ? modified
      : new Date(nowMs).toISOString()
  const serialized = serializeMemory({
    name,
    description,
    type,
    modified: isoModified,
    pinned: nextPinned,
    content,
  })
  if (typeof storageDir === 'string' && storageDir.trim()) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } else {
    ensureScopeMeta(dataDir, { scopeKey, label, rootPath })
  }
  atomicWriteFile(targetPath, serialized)
  rebuildIndex(dataDir, scopeKey, { nowMs, storageDir })
  return readMemoryFile(dataDir, scopeKey, filename, { nowMs, storageDir })
}

export function deleteMemoryFile(
  dataDir,
  scopeKey,
  file,
  { nowMs = Date.now(), archive = false, storageDir, protectPinned = false } = {},
) {
  const filename = sanitizeMemoryFile(file)
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const filePath = join(dir, filename)
  if (!existsSync(filePath)) return false

  const raw = readFileSync(filePath, 'utf8')
  if (protectPinned) {
    const parsed = parseFrontmatter(raw, filename)
    if (parsed.pinned === true) {
      throw codedError('PINNED_MEMORY', `Refusing to delete pinned memory file: ${filename}`)
    }
  }

  if (archive) {
    const archiveDir = join(dir, ARCHIVE_DIR)
    const archiveName = `${compactIsoStamp(nowMs)}-${randomUUID().slice(0, 4)}_${filename}`
    atomicWriteFile(join(archiveDir, archiveName), raw)
  }

  try {
    unlinkSync(filePath)
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
  rebuildIndex(dataDir, scopeKey, { nowMs, storageDir })
  return true
}

export function setMemoryPinned(
  dataDir,
  scopeKey,
  file,
  pinned,
  { nowMs = Date.now(), storageDir } = {},
) {
  const existing = readMemoryFile(dataDir, scopeKey, file, { nowMs, storageDir })
  if (!existing) return null
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const serialized = serializeMemory({
    name: existing.name,
    description: existing.description,
    type: existing.type,
    modified: new Date(nowMs).toISOString(),
    pinned: Boolean(pinned),
    content: existing.content,
  })
  atomicWriteFile(join(dir, existing.file), serialized)
  rebuildIndex(dataDir, scopeKey, { nowMs, storageDir })
  return readMemoryFile(dataDir, scopeKey, existing.file, { nowMs, storageDir })
}

export function archiveScopeMemory(
  dataDir,
  scopeKey,
  archiveTargetDir = null,
  { storageDir, nowMs = Date.now() } = {},
) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  if (!existsSync(dir)) {
    return { archived: false, path: null }
  }
  const safeScope = normalizeScopeId(scopeKey)
  const dest =
    typeof archiveTargetDir === 'string' && archiveTargetDir.trim()
      ? resolve(archiveTargetDir.trim())
      : join(dataDir, 'archive', `${safeScope}-${compactIsoStamp(nowMs)}-${randomUUID().slice(0, 4)}`)
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  try {
    renameSync(dir, dest)
  } catch (err) {
    if (err.code === 'EXDEV') {
      cpSync(dir, dest, { recursive: true })
      rmSync(dir, { recursive: true, force: true })
    } else {
      throw err
    }
  }
  return { archived: true, path: dest }
}

export function createDreamBackup(dataDir, scopeKey, { nowMs = Date.now(), storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const backupId = `${compactIsoStamp(nowMs)}-${randomUUID().slice(0, 4)}`
  const backupRoot = join(dir, BACKUP_DIR)
  const backupDir = join(backupRoot, backupId)
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })

  const backedUpFiles = []
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    const isTopicMd =
      name.toLowerCase().endsWith('.md') && !name.startsWith('.')
    const isMeta = name === META_FILE
    if (!isTopicMd && !isMeta) continue
    copyFileSync(join(dir, name), join(backupDir, name))
    if (isTopicMd && name.toLowerCase() !== 'memory.md' && name.toLowerCase() !== 'index.md') {
      backedUpFiles.push(name)
    }
  }

  atomicWriteFile(
    join(backupDir, '.manifest.json'),
    JSON.stringify({
      backupId,
      createdAt: nowMs,
      files: backedUpFiles,
    }, null, 2) + '\n',
  )

  // Prune older snapshots beyond MAX_DREAM_BACKUPS
  try {
    const allBackups = readdirSync(backupRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
    while (allBackups.length > MAX_DREAM_BACKUPS) {
      const oldest = allBackups.shift()
      if (oldest) {
        rmSync(join(backupRoot, oldest), { recursive: true, force: true })
      }
    }
  } catch {
    // Ignore backup pruning errors
  }

  return {
    backupId,
    backupDir,
    fileCount: backedUpFiles.length,
  }
}

export function listDreamBackups(dataDir, scopeKey, { storageDir } = {}) {
  const backupRoot = join(resolveScopeMemoryDir(dataDir, scopeKey, storageDir), BACKUP_DIR)
  let entries
  try {
    entries = readdirSync(backupRoot, { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }

  const list = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const bDir = join(backupRoot, entry.name)
    let createdAt = statSync(bDir).mtimeMs
    let files = []
    try {
      const manifest = JSON.parse(readFileSync(join(bDir, '.manifest.json'), 'utf8'))
      if (typeof manifest?.createdAt === 'number' && Number.isFinite(manifest.createdAt)) {
        createdAt = manifest.createdAt
      }
      if (Array.isArray(manifest?.files)) {
        files = manifest.files
      }
    } catch {
      files = readdirSync(bDir).filter(
        (f) => f.toLowerCase().endsWith('.md') && !f.startsWith('.') && f.toLowerCase() !== 'memory.md',
      )
    }
    list.push({
      backupId: entry.name,
      createdAt,
      fileCount: files.length,
      files,
    })
  }

  list.sort((a, b) => (b.createdAt - a.createdAt) || b.backupId.localeCompare(a.backupId))
  return list
}

export function rollbackDreamBackup(
  dataDir,
  scopeKey,
  backupId = null,
  { nowMs = Date.now(), storageDir } = {},
) {
  const backups = listDreamBackups(dataDir, scopeKey, { storageDir })
  if (backups.length === 0) {
    throw codedError('NO_DREAM_BACKUP', 'No Dream backup snapshot exists for this scope')
  }

  let target
  if (backupId !== null && backupId !== undefined && String(backupId).trim() !== '') {
    const cleanId = String(backupId).trim()
    if (cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('..')) {
      throw codedError('INVALID_BACKUP_ID', 'Invalid backup ID')
    }
    target = backups.find((b) => b.backupId === cleanId)
    if (!target) {
      throw codedError('BACKUP_NOT_FOUND', `Dream backup not found: ${cleanId}`)
    }
  } else {
    target = backups[0]
  }

  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const backupDir = join(dir, BACKUP_DIR, target.backupId)
  const backupEntries = readdirSync(backupDir, { withFileTypes: true })
  const restoreTopicFiles = new Set()

  for (const entry of backupEntries) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (name === '.manifest.json') continue
    const raw = readFileSync(join(backupDir, name), 'utf8')
    atomicWriteFile(join(dir, name), raw)
    if (name.toLowerCase().endsWith('.md') && !name.startsWith('.') && name.toLowerCase() !== 'memory.md') {
      restoreTopicFiles.add(name)
    }
  }

  // Remove any topic .md files added after the snapshot
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (
      name.toLowerCase().endsWith('.md') &&
      !name.startsWith('.') &&
      name.toLowerCase() !== 'memory.md' &&
      name.toLowerCase() !== 'index.md' &&
      !restoreTopicFiles.has(name)
    ) {
      unlinkSync(join(dir, name))
    }
  }

  rebuildIndex(dataDir, scopeKey, { nowMs, storageDir })
  return {
    restored: true,
    backupId: target.backupId,
    fileCount: restoreTopicFiles.size,
  }
}

export function deleteScopeMemoryDir(dataDir, scopeKey, { storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  rmSync(dir, { recursive: true, force: true })
}

function defaultMeta() {
  return {
    extractedBySession: {},
    lastConsolidatedAt: null,
    lastConsolidatedEventId: 0,
    lastDreamSummary: '',
    lastDreamBackupId: null,
  }
}

export function readMeta(dataDir, scopeKey, { storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  const metaPath = join(dir, META_FILE)
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return defaultMeta()
    return {
      extractedBySession:
        parsed.extractedBySession && typeof parsed.extractedBySession === 'object'
          ? { ...parsed.extractedBySession }
          : {},
      lastConsolidatedAt:
        typeof parsed.lastConsolidatedAt === 'number' && Number.isFinite(parsed.lastConsolidatedAt)
          ? parsed.lastConsolidatedAt
          : null,
      lastConsolidatedEventId:
        typeof parsed.lastConsolidatedEventId === 'number' && Number.isFinite(parsed.lastConsolidatedEventId)
          ? parsed.lastConsolidatedEventId
          : 0,
      lastDreamSummary: typeof parsed.lastDreamSummary === 'string' ? parsed.lastDreamSummary : '',
      lastDreamBackupId: typeof parsed.lastDreamBackupId === 'string' ? parsed.lastDreamBackupId : null,
    }
  } catch {
    return defaultMeta()
  }
}

export function writeMeta(dataDir, scopeKey, meta, { storageDir } = {}) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  atomicWriteFile(join(dir, META_FILE), JSON.stringify(meta, null, 2) + '\n')
}

function lockAgeMs(lockPath, nowMs) {
  try {
    const st = statSync(lockPath)
    let acquiredAt = st.mtimeMs
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8'))
      if (typeof parsed?.acquiredAt === 'number' && Number.isFinite(parsed.acquiredAt)) {
        acquiredAt = parsed.acquiredAt
      }
    } catch {
      // Fall back to filesystem mtime if lock payload is unreadable
    }
    return nowMs - acquiredAt
  } catch {
    return -1
  }
}

export function acquireConsolidationLock(
  dataDir,
  scopeKey,
  { nowMs = Date.now(), staleMs = LOCK_STALE_MS, storageDir } = {},
) {
  const dir = resolveScopeMemoryDir(dataDir, scopeKey, storageDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lockPath = join(dir, LOCK_FILE)

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: nowMs }) + '\n', null, 'utf8')
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        acquired: true,
        lockPath,
        release() {
          if (released) return
          released = true
          try {
            unlinkSync(lockPath)
          } catch {
            // Ignore missing lock on release
          }
        },
      }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const age = lockAgeMs(lockPath, nowMs)
      if (attempt === 0 && age >= staleMs) {
        try {
          unlinkSync(lockPath)
        } catch {
          // Another process may have reclaimed or removed it
        }
        continue
      }
      return { acquired: false, lockPath }
    }
  }

  return { acquired: false, lockPath }
}

/**
 * Evaluate Claude Code 3-gate Auto-Dream eligibility, hardened for single infinite sessions:
 * Gate 1: Time (>= 24h since last consolidation, or never consolidated)
 * Gate 2: Activity (sessions >= 5 OR turns >= 20 OR compactions >= 3)
 * Gate 3: Lock (checked by acquireConsolidationLock)
 */
export function evaluateDreamGates({
  lastConsolidatedAt,
  touchedSessions = 0,
  touchedTurns = 0,
  touchedCompactions = 0,
  nowMs = Date.now(),
  minHours = DREAM_MIN_HOURS,
  minSessions = DREAM_MIN_SESSIONS,
  minTurns = DREAM_MIN_TURNS,
  minCompactions = DREAM_MIN_COMPACTIONS,
  force = false,
}) {
  if (force) return { eligible: true, reason: 'forced' }
  if (lastConsolidatedAt != null && nowMs - lastConsolidatedAt < minHours * 3_600_000) {
    return { eligible: false, reason: 'time_gate' }
  }
  if (
    touchedSessions >= minSessions ||
    touchedTurns >= minTurns ||
    touchedCompactions >= minCompactions
  ) {
    return { eligible: true, reason: 'gates_passed' }
  }
  return { eligible: false, reason: 'activity_gate' }
}
