import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  MAX_DREAM_BACKUPS,
  MAX_INDEX_BYTES,
  MAX_INDEX_LINES,
  acquireConsolidationLock,
  containsSecret,
  createDreamBackup,
  deleteMemoryFile,
  evaluateDreamGates,
  isGenericTypeFilename,
  listDreamBackups,
  memoryFreshness,
  parseFrontmatter,
  readMemoryFile,
  readMemoryIndex,
  rollbackDreamBackup,
  sanitizeMemoryFile,
  scanMemoryFiles,
  serializeMemory,
  truncateEntrypointContent,
  writeMemoryFile,
} from '../src/memory-store.js'
import {
  findProjectRoot,
  isSubagentSession,
  listScopes,
  normalizeScopeId,
  resolveScopeForSession,
  scopeMemoryDir,
  validateScopeKey,
} from '../src/scope.js'

let dataDir

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dk-mem-store-test-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

describe('scope resolution and isolation', () => {
  it('resolves git repo and worktree roots upward from nested directories', () => {
    const repo = join(dataDir, 'my-repo')
    const nested = join(repo, 'src', 'host')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(nested, { recursive: true })
    assert.equal(findProjectRoot(nested), repo)

    const worktree = join(dataDir, 'my-worktree')
    const wtNested = join(worktree, 'packages', 'core')
    mkdirSync(wtNested, { recursive: true })
    writeFileSync(join(worktree, '.git'), 'gitdir: /tmp/fake-git-dir\n', 'utf8')
    assert.equal(findProjectRoot(wtNested), worktree)

    const s1 = resolveScopeForSession(dataDir, { header: { cwd: nested } })
    const s2 = resolveScopeForSession(dataDir, { header: { cwd: repo } })
    assert.equal(s1.scopeKey, s2.scopeKey)
    assert.equal(s1.label, 'my-repo')
  })

  it('normalizes explicit scopeIds and falls back to global when cwd is absent', () => {
    assert.equal(normalizeScopeId('bot:main-bot'), 'bot__main-bot')
    assert.equal(validateScopeKey('bot:main-bot'), 'bot:main-bot')
    assert.equal(resolveScopeForSession(dataDir, { header: {} }).scopeKey, 'global')
    assert.equal(resolveScopeForSession(dataDir, { header: {} }, 'bot:research').scopeKey, 'bot__research')
    assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
    assert.equal(isSubagentSession({ header: { origin: 'user' } }), false)

    for (const bad of ['', '.', '..', '.hidden', 'a/b', 'a\\b', '../escape', 'x\0y']) {
      assert.throws(() => validateScopeKey(bad))
      assert.throws(() => scopeMemoryDir(dataDir, bad))
    }
  })
})

describe('memory-store frontmatter, caps, freshness, guards, backups', () => {
  const scopeKey = 'proj-abcd1234'

  it('round-trips YAML frontmatter including special chars and CJK', () => {
    const raw = serializeMemory({
      name: '架构规范: Phase "A"',
      description: '使用中文与 YAML: colon 特殊符号',
      type: 'feedback',
      modified: '2026-06-01T12:00:00.000Z',
      content: 'line 1\n- rule: no mock shortcuts',
    })
    const parsed = parseFrontmatter(raw, 'feedback_style.md')
    assert.equal(parsed.name, '架构规范: Phase "A"')
    assert.equal(parsed.description, '使用中文与 YAML: colon 特殊符号')
    assert.equal(parsed.type, 'feedback')
    assert.equal(parsed.hasFrontmatter, true)
    assert.match(parsed.content, /no mock shortcuts/)
  })

  it('enforces MEMORY.md 200-line and 25,000-byte UTF-8 truncation caps', () => {
    const manyLines = Array.from({ length: 240 }, (_, i) => `- item ${i}`).join('\n')
    const byLine = truncateEntrypointContent(manyLines)
    assert.equal(byLine.truncated, true)
    assert.equal(byLine.lines, MAX_INDEX_LINES)

    const longCjk = Array.from(
      { length: 190 },
      (_, i) => `- 行${i}：` + '中文多字节索引条目填充内容用于验证字节上限'.repeat(4),
    ).join('\n')
    assert.ok(Buffer.byteLength(longCjk, 'utf8') > MAX_INDEX_BYTES)
    const byByte = truncateEntrypointContent(longCjk)
    assert.equal(byByte.truncated, true)
    assert.ok(byByte.lines < MAX_INDEX_LINES)
    assert.ok(byByte.bodyBytes <= MAX_INDEX_BYTES)
  })

  it('computes freshness warnings strictly past 1 day', () => {
    const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0)
    assert.equal(memoryFreshness(nowMs - 20 * 3_600_000, nowMs).stale, false)
    const old = memoryFreshness(nowMs - 3 * 86_400_000, nowMs)
    assert.equal(old.stale, true)
    assert.equal(old.ageDays, 3)
    assert.match(old.warning, /3 days old/)
  })

  it('rejects secrets and unsafe/reserved filenames', () => {
    assert.equal(containsSecret('sk-proj-abcdefghijklmnopqrstuvwxyz123456'), true)
    assert.equal(containsSecret('ghp_abcdefghijklmnopqrstuvwxyz123456'), true)
    assert.equal(containsSecret('AKIAIOSFODNN7EXAMPLE'), true)
    assert.equal(containsSecret('-----BEGIN RSA PRIVATE KEY-----'), true)
    assert.equal(containsSecret('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc'), true)
    assert.equal(containsSecret('Port 8080 and Redis host localhost'), false)

    assert.throws(
      () =>
        writeMemoryFile(dataDir, scopeKey, {
          name: 'secret',
          type: 'reference',
          description: 'token',
          content: 'apiKey=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
        }),
      { code: 'SECRET_DETECTED' },
    )

    for (const bad of ['MEMORY.md', 'index.md', '../evil.md', '.env.md', 'dir/file.md', '']) {
      assert.throws(() => sanitizeMemoryFile(bad), { code: 'INVALID_FILE' })
    }
  })

  it('guards against bare generic type filenames colliding on new files while allowing updates', () => {
    assert.equal(isGenericTypeFilename('project.md'), true)
    assert.equal(isGenericTypeFilename('feedback.md'), true)
    assert.equal(isGenericTypeFilename('project_redis.md'), false)

    // Generic name when not yet on disk -> redirected to descriptive slug
    const first = writeMemoryFile(dataDir, scopeKey, {
      file: 'project.md',
      name: 'Redis Cluster Port',
      type: 'project',
      description: 'Redis port 6380',
      content: 'Cluster uses port 6380.',
    })
    assert.notEqual(first.file, 'project.md')
    assert.match(first.file, /^project_redis_cluster_port/)

    const second = writeMemoryFile(dataDir, scopeKey, {
      file: 'project.md',
      name: 'Postgres Port',
      type: 'project',
      description: 'Postgres port 5432',
      content: 'DB uses port 5432.',
    })
    assert.notEqual(second.file, first.file)
    assert.equal(scanMemoryFiles(dataDir, scopeKey).length, 2)

    // If a pre-existing project.md file already exists on disk, it updates in place
    const dir = scopeMemoryDir(dataDir, scopeKey)
    writeFileSync(join(dir, 'project.md'), serializeMemory({
      name: 'Legacy Project',
      type: 'project',
      description: 'legacy',
      content: 'old line',
    }), 'utf8')
    const updatedLegacy = writeMemoryFile(dataDir, scopeKey, {
      file: 'project.md',
      name: 'Legacy Project',
      type: 'project',
      description: 'legacy updated',
      content: 'new line',
    })
    assert.equal(updatedLegacy.file, 'project.md')
    assert.match(readMemoryFile(dataDir, scopeKey, 'project.md').content, /new line/)
  })

  it('supports .consolidation-lock exclusivity and 1h stale lock reclamation', () => {
    const t0 = 1_700_000_000_000
    const lock1 = acquireConsolidationLock(dataDir, scopeKey, { nowMs: t0 })
    assert.equal(lock1.acquired, true)

    const lock2 = acquireConsolidationLock(dataDir, scopeKey, { nowMs: t0 + 10_000 })
    assert.equal(lock2.acquired, false)

    // After > 1 hour stale threshold, next caller reclaims lock
    const lock3 = acquireConsolidationLock(dataDir, scopeKey, { nowMs: t0 + 3_700_000 })
    assert.equal(lock3.acquired, true)
    lock3.release()
  })

  it('evaluates infinite-session 3-gate Dream eligibility (sessions, turns, compactions, time)', () => {
    const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0)
    // Blocked by time gate when < 24h elapsed
    assert.equal(
      evaluateDreamGates({
        lastConsolidatedAt: nowMs - 2 * 3_600_000,
        touchedSessions: 10,
        touchedTurns: 50,
        touchedCompactions: 5,
        nowMs,
      }).reason,
      'time_gate',
    )
    // Blocked by activity gate when 1 session, 5 turns, 0 compactions
    assert.equal(
      evaluateDreamGates({
        lastConsolidatedAt: null,
        touchedSessions: 1,
        touchedTurns: 5,
        touchedCompactions: 0,
        nowMs,
      }).reason,
      'activity_gate',
    )
    // Passes on 20 turns inside ONE infinite session
    assert.equal(
      evaluateDreamGates({
        lastConsolidatedAt: null,
        touchedSessions: 1,
        touchedTurns: 20,
        touchedCompactions: 0,
        nowMs,
      }).eligible,
      true,
    )
    // Passes on 3 compactions inside ONE infinite session
    assert.equal(
      evaluateDreamGates({
        lastConsolidatedAt: nowMs - 25 * 3_600_000,
        touchedSessions: 1,
        touchedTurns: 8,
        touchedCompactions: 3,
        nowMs,
      }).eligible,
      true,
    )
    // Passes on >= 5 sessions
    assert.equal(
      evaluateDreamGates({
        lastConsolidatedAt: null,
        touchedSessions: 5,
        touchedTurns: 5,
        touchedCompactions: 0,
        nowMs,
      }).eligible,
      true,
    )
    // Forced bypasses time & activity gates
    assert.equal(
      evaluateDreamGates({
        lastConsolidatedAt: nowMs - 1000,
        touchedSessions: 0,
        nowMs,
        force: true,
      }).reason,
      'forced',
    )
  })

  it('soft-archives deleted files, snapshots Dream backups capped at 5, and rolls back cleanly', () => {
    const now0 = Date.UTC(2026, 5, 1, 0, 0, 0)
    const m1 = writeMemoryFile(dataDir, scopeKey, {
      name: 'Keep Fact',
      type: 'project',
      description: 'keep',
      content: 'Important detail A',
    }, { nowMs: now0 })
    const m2 = writeMemoryFile(dataDir, scopeKey, {
      name: 'Temp Fact',
      type: 'project',
      description: 'temp',
      content: 'Temporary detail B',
    }, { nowMs: now0 + 1000 })

    // Create 6 backups -> capped at MAX_DREAM_BACKUPS (5)
    let targetBackupId = null
    for (let i = 0; i < 6; i++) {
      const b = createDreamBackup(dataDir, scopeKey, { nowMs: now0 + 10_000 + i * 1000 })
      targetBackupId = b.backupId
    }
    const backups = listDreamBackups(dataDir, scopeKey)
    assert.equal(backups.length, MAX_DREAM_BACKUPS)
    assert.equal(backups[0].backupId, targetBackupId)

    // Soft-archive deletion + add new post-dream file
    assert.equal(deleteMemoryFile(dataDir, scopeKey, m2.file, { archive: true, nowMs: now0 + 20_000 }), true)
    const m3 = writeMemoryFile(dataDir, scopeKey, {
      name: 'Post Dream Mistake',
      type: 'project',
      description: 'mistake',
      content: 'Should disappear on rollback',
    }, { nowMs: now0 + 21_000 })

    const archiveFiles = readdirSync(join(scopeMemoryDir(dataDir, scopeKey), '.archive'))
    assert.equal(archiveFiles.length, 1)
    assert.ok(archiveFiles[0].endsWith(`_${m2.file}`))

    // Rollback to latest snapshot
    const rb = rollbackDreamBackup(dataDir, scopeKey)
    assert.equal(rb.restored, true)
    assert.equal(rb.backupId, targetBackupId)
    assert.ok(readMemoryFile(dataDir, scopeKey, m1.file))
    assert.ok(readMemoryFile(dataDir, scopeKey, m2.file))
    assert.equal(readMemoryFile(dataDir, scopeKey, m3.file), null)
    const idx = readMemoryIndex(dataDir, scopeKey)
    assert.match(idx.content, /Keep Fact/)
    assert.match(idx.content, /Temp Fact/)
    assert.doesNotMatch(idx.content, /Post Dream Mistake/)
    assert.ok(existsSync(join(dataDir, 'scopes', scopeKey, '.scope.json')))
    assert.equal(listScopes(dataDir).length, 1)
  })
})
