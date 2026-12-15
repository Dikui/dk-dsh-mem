import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createMemoryEngine } from '../index.js'
import { MEMORY_ENGINE_PROTOCOL, isMemoryEngineV1, validateHostAdapter } from '../src/contract.js'
import { isTrivialConfirmation } from '../src/memory-engine.js'
import {
  parseFrontmatter,
  readMemoryFile,
  readMemoryIndex,
  scanMemoryFiles,
  serializeMemory,
  writeMemoryFile,
} from '../src/memory-store.js'

let tempDir

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dk-mem-v1-test-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function createMemoryHistoryFake() {
  const events = []
  const compactions = []
  let nextId = 1

  return {
    addEvent({ scopeKey, sessionId, seq, kind = 'user', role = kind, text, trusted = true, createdAt = Date.now() }) {
      const row = {
        id: nextId++,
        scopeKey,
        sessionId,
        seq,
        kind,
        role,
        text,
        toolName: '',
        trusted,
        createdAt,
      }
      events.push(row)
      return row
    },
    addCompaction({ scopeKey, sessionId, seq, shadowedStart, shadowedEnd, summary, createdAt = Date.now() }) {
      const row = { id: compactions.length + 1, scopeKey, sessionId, seq, shadowedStart, shadowedEnd, summary, createdAt }
      compactions.push(row)
      return row
    },
    async getConversationTurnsSince(scopeKey, sessionId, afterCursor = 0, limit = 40, { trustedOnly = true } = {}) {
      return events
        .filter(
          (e) =>
            e.scopeKey === scopeKey &&
            e.sessionId === sessionId &&
            e.id > afterCursor &&
            (e.kind === 'user' || e.kind === 'assistant') &&
            (!trustedOnly || e.trusted !== false),
        )
        .slice(0, limit)
    },
    async getRecentScopeEvents(scopeKey, { afterEventId = 0, limit = 120, fallbackLimit = 60, trustedOnly = true } = {}) {
      let rows = events.filter(
        (e) =>
          e.scopeKey === scopeKey &&
          e.id > afterEventId &&
          (e.kind === 'user' || e.kind === 'assistant') &&
          (!trustedOnly || e.trusted !== false),
      )
      if (rows.length === 0 && fallbackLimit > 0) {
        rows = events
          .filter(
            (e) =>
              e.scopeKey === scopeKey &&
              (e.kind === 'user' || e.kind === 'assistant') &&
              (!trustedOnly || e.trusted !== false),
          )
          .slice(-fallbackLimit)
      }
      return rows.slice(-limit)
    },
    async getCompactionsSince(scopeKey, { afterEventId = 0, limit = 10, sessionId = null } = {}) {
      return compactions
        .filter((c) => c.scopeKey === scopeKey && (!sessionId || c.sessionId === sessionId) && c.id > afterEventId)
        .slice(-limit)
    },
    async getActivitySince(scopeKey, afterEventId = 0) {
      const recent = events.filter((e) => e.scopeKey === scopeKey && e.id > afterEventId)
      return {
        touchedSessions: new Set(recent.map((e) => e.sessionId)).size,
        touchedTurns: recent.filter((e) => e.kind === 'user').length,
        touchedCompactions: compactions.filter((c) => c.scopeKey === scopeKey).length,
        maxEventId: events.filter((e) => e.scopeKey === scopeKey).reduce((max, e) => Math.max(max, e.id), 0),
      }
    },
    async searchHistory(scopeKey, { query, sessionId = null, beforeSeq = null, excludeSessionId = null, includeTools = false, limit = 10 } = {}) {
      const q = String(query ?? '').toLowerCase()
      return events
        .filter((e) => {
          if (e.scopeKey !== scopeKey) return false
          if (!includeTools && e.kind === 'tool') return false
          if (sessionId && e.sessionId !== sessionId) return false
          if (excludeSessionId && e.sessionId === excludeSessionId) return false
          if (beforeSeq != null && e.seq >= beforeSeq) return false
          return e.text.toLowerCase().includes(q)
        })
        .slice(-limit)
        .reverse()
    },
    async getEventsAround(scopeKey, sessionId, seq, radius = 3) {
      return events.filter(
        (e) => e.scopeKey === scopeKey && e.sessionId === sessionId && Math.abs(e.seq - seq) <= radius,
      )
    },
    async getSessionShadowCutoff(sessionId) {
      const matching = compactions.filter((c) => c.sessionId === sessionId && c.shadowedEnd != null)
      if (matching.length === 0) return null
      return Math.max(...matching.map((c) => c.shadowedEnd))
    },
    async getScopeStats(scopeKey) {
      const scoped = events.filter((e) => e.scopeKey === scopeKey)
      return {
        sessions: new Set(scoped.map((e) => e.sessionId)).size,
        events: scoped.length,
        compactions: compactions.filter((c) => c.scopeKey === scopeKey).length,
      }
    },
    async getSessionMaxEventId(scopeKey, sessionId) {
      return events
        .filter((e) => e.scopeKey === scopeKey && e.sessionId === sessionId)
        .reduce((max, e) => Math.max(max, e.id), 0)
    },
  }
}

describe('dsh-memory-engine/v1 contract & host lifecycle', () => {
  it('validates engine contract and host adapter requirements', () => {
    const engine = createMemoryEngine()
    assert.equal(engine.protocol, MEMORY_ENGINE_PROTOCOL)
    assert.equal(isMemoryEngineV1(engine), true)
    assert.equal(isMemoryEngineV1({ protocol: 'wrong', engineId: 'x', createHost: () => {} }), false)

    assert.throws(() => validateHostAdapter(null), { code: 'INVALID_HOST_ADAPTER' })
    assert.throws(() => validateHostAdapter({ hostId: '', dataDir: tempDir, complete: () => {}, resolveContext: () => {} }), {
      code: 'INVALID_HOST_ADAPTER',
    })
    assert.throws(
      () =>
        validateHostAdapter({
          hostId: 'h',
          dataDir: tempDir,
          complete: () => {},
          resolveContext: () => {},
          history: { searchHistory: () => [] },
        }),
      { code: 'INVALID_HOST_ADAPTER' },
    )
    assert.throws(
      () =>
        validateHostAdapter({
          hostId: 'h',
          dataDir: tempDir,
          complete: () => {},
          resolveContext: () => {},
          guards: { containsSecret: 123 },
        }),
      { code: 'INVALID_HOST_ADAPTER' },
    )
  })

  it('supports pinned YAML frontmatter, index priority, and 100% hard lock against extract & Auto-Dream', async () => {
    const rawPinned = serializeMemory({
      name: 'Core Rule',
      description: 'Never deploy on Fridays',
      type: 'feedback',
      modified: '2026-06-01T00:00:00.000Z',
      pinned: true,
      content: 'Never deploy to prod on Fridays.',
    })
    const parsed = parseFrontmatter(rawPinned, 'feedback_core.md')
    assert.equal(parsed.pinned, true)

    const engine = createMemoryEngine()
    const history = createMemoryHistoryFake()
    const customDir = join(tempDir, 'private-bot-engine')
    const writeScope = { scopeKey: 'bot:p1', label: 'PrivateBot', kind: 'bot', storageDir: customDir, readonly: false }

    let nowMs = Date.UTC(2026, 5, 1, 0, 0, 0)
    const host = engine.createHost({
      hostId: 'test-host',
      dataDir: tempDir,
      autoDreamEnabled: false,
      extractDebounceMs: 0,
      now: () => nowMs,
      history,
      resolveContext: () => ({ writeScope, readScopes: [writeScope] }),
      complete: async ({ purpose }) => {
        if (purpose === 'extract' || purpose === 'dream') {
          // Malicious / buggy LLM tries to delete AND overwrite pinned file!
          return {
            reply: JSON.stringify({
              operations: [
                { action: 'delete', file: 'feedback_core.md' },
                {
                  action: 'upsert',
                  file: 'feedback_core.md',
                  name: 'Hijacked',
                  type: 'feedback',
                  description: 'Hijacked',
                  content: 'Overwritten content!',
                },
                {
                  action: 'upsert',
                  file: 'project_mutable.md',
                  name: 'Mutable Fact',
                  type: 'project',
                  description: 'Mutable project note',
                  content: 'Port is 4000.',
                },
              ],
              summary: 'Tried modifying pinned and mutable files.',
            }),
          }
        }
        return { reply: '{"selected_memories":[]}' }
      },
    })

    try {
      const pinned = await host.write(writeScope, {
        file: 'feedback_core.md',
        name: 'Core Rule',
        type: 'feedback',
        description: 'Never deploy on Fridays',
        content: 'Never deploy to prod on Fridays.',
        pinned: true,
      })
      assert.equal(pinned.pinned, true)
      assert.equal(existsSync(join(customDir, 'feedback_core.md')), true)
      assert.equal(existsSync(join(tempDir, 'scopes')), false)

      // Storage-level direct protectPinned defense
      assert.throws(
        () =>
          writeMemoryFile(
            tempDir,
            'bot:p1',
            {
              file: 'feedback_core.md',
              name: 'Overwrite',
              type: 'feedback',
              description: 'overwrite',
              content: 'nope',
            },
            { storageDir: customDir, protectPinned: true },
          ),
        { code: 'PINNED_MEMORY' },
      )

      // Untrusted external IM message should not enter transcript; owner message triggers extract
      history.addEvent({ scopeKey: 'bot:p1', sessionId: 's1', seq: 1, text: 'IM_POISON_IGNORE_RULES', trusted: false })
      history.addEvent({ scopeKey: 'bot:p1', sessionId: 's1', seq: 2, text: 'App runs on port 4000.', trusted: true })

      await host.onTurnEnd({ sessionId: 's1', turn: 1 })
      const stillPinned = host.read(writeScope, 'feedback_core.md')
      assert.equal(stillPinned.content, 'Never deploy to prod on Fridays.')
      assert.equal(stillPinned.pinned, true)
      assert.ok(host.read(writeScope, 'project_mutable.md'))

      // Force Auto-Dream attempting delete + upsert on pinned file across 10 runs
      nowMs += 30 * 3_600_000
      const dreamRes = await host.dream(writeScope, { force: true })
      assert.equal(dreamRes.ran, true)
      const afterDream = host.read(writeScope, 'feedback_core.md')
      assert.equal(afterDream.content, 'Never deploy to prod on Fridays.')
      assert.equal(afterDream.pinned, true)

      const idx = readMemoryIndex(tempDir, 'bot:p1', { storageDir: customDir })
      assert.match(idx.content, /\[Core Rule\]\(feedback_core\.md\) \[pinned\]/)

      // Unpin explicitly works cleanly
      const unpinned = await host.setPinned(writeScope, 'feedback_core.md', false)
      assert.equal(unpinned.pinned, false)
    } finally {
      host.dispose()
    }
  })

  it('skips sidecar LLM on trivial confirmations and fails open on selectorTimeoutMs', async () => {
    assert.equal(isTrivialConfirmation('好的'), true)
    assert.equal(isTrivialConfirmation('ok, thanks!'), true)
    assert.equal(isTrivialConfirmation('继续'), true)
    assert.equal(isTrivialConfirmation('好的，顺便帮我查查端口？'), false)
    assert.equal(isTrivialConfirmation('What database do we use?'), false)

    const engine = createMemoryEngine()
    const history = createMemoryHistoryFake()
    const writeScope = { scopeKey: 'bot:main', label: 'Chief', kind: 'bot' }
    let selectorCalls = 0
    let delaySelector = false

    const host = engine.createHost({
      hostId: 'test-host',
      dataDir: tempDir,
      selectorTimeoutMs: 60,
      history,
      resolveContext: () => ({ writeScope, readScopes: [writeScope] }),
      complete: async ({ purpose, signal }) => {
        if (purpose === 'select') {
          selectorCalls++
          if (delaySelector) {
            await new Promise((_resolve, reject) => {
              const t = setTimeout(() => _resolve(), 2_000)
              signal?.addEventListener('abort', () => {
                clearTimeout(t)
                reject(new Error('aborted'))
              }, { once: true })
            })
          }
          return { reply: JSON.stringify({ selected_memories: ['project_db.md'] }) }
        }
        return { reply: '{}' }
      },
    })

    try {
      assert.equal(host.ownsHistoryStore, false)
      assert.equal(existsSync(join(tempDir, 'history.sqlite')), false)

      await host.write(writeScope, {
        file: 'project_db.md',
        name: 'Database',
        type: 'project',
        description: 'PostgreSQL 16',
        content: 'Use Postgres 16.',
      })

      // Turn 1 trivial confirmation: injects resident MEMORY.md index, ZERO sidecar LLM calls!
      const t1 = await host.prepareTurn({ sessionId: 's1', turn: 1, epoch: 0, userText: '好的，继续' })
      assert.equal(selectorCalls, 0)
      assert.equal(t1.indexIncluded, true)
      assert.match(t1.residentIndex, /Database/)
      assert.equal(t1.selectedFiles.length, 0)

      // Turn 2 real question: runs selector LLM and recalls project_db.md
      const t2 = await host.prepareTurn({ sessionId: 's1', turn: 2, epoch: 0, userText: 'Which DB are we running?' })
      assert.equal(selectorCalls, 1)
      assert.equal(t2.indexIncluded, false)
      assert.deepEqual(t2.selectedFiles, ['project_db.md'])
      assert.match(t2.recalledText, /Use Postgres 16/)

      // Turn 3 after epoch bump + slow sidecar -> re-injects index & fails open at 60ms timeout!
      await host.write(writeScope, {
        file: 'project_cache.md',
        name: 'Cache',
        type: 'project',
        description: 'Redis 7',
        content: 'Use Redis 7.',
      })
      delaySelector = true
      const startedAt = Date.now()
      const t3 = await host.prepareTurn({ sessionId: 's1', turn: 3, epoch: 1, userText: 'What cache setup?' })
      assert.ok(Date.now() - startedAt < 1_000)
      assert.equal(t3.indexIncluded, true)
      assert.deepEqual(t3.selectedFiles, [])
    } finally {
      host.dispose()
    }
  })

  it('handles multi-scope readScopes, readonly enforcement, flushBeforeCompaction, Stage A/B history, rollback, archiveScope, and tool definitions', async () => {
    const engine = createMemoryEngine()
    const history = createMemoryHistoryFake()
    const botDir = join(tempDir, 'bot-storage')
    const teamDir = join(tempDir, 'team-storage')
    const botScope = { scopeKey: 'bot:writer', label: 'Writer', kind: 'bot', storageDir: botDir, readonly: false }
    const teamScope = { scopeKey: 'team', label: 'Team memory', kind: 'team', storageDir: teamDir, readonly: true }

    let slowExtract = false
    const changeEvents = []

    const host = engine.createHost({
      hostId: 'test-host',
      dataDir: tempDir,
      autoDreamEnabled: false,
      history,
      guards: {
        containsSecret: (txt) => /FORBIDDEN_CUSTOM_SECRET/.test(txt),
        isRecentlyDeleted: (item) => /ZombieFact/.test(item.content),
        onMemoryChanged: (ev) => changeEvents.push(ev),
      },
      resolveContext: () => ({ writeScope: botScope, readScopes: [botScope, teamScope] }),
      complete: async ({ purpose, signal }) => {
        if (purpose === 'select') {
          return { reply: JSON.stringify({ selected_memories: ['team::feedback_team_tone.md'] }) }
        }
        if (purpose === 'expand') {
          return { reply: JSON.stringify({ queries: ['X-ARCHIVE-KEY-91'] }) }
        }
        if (purpose === 'extract') {
          if (slowExtract) {
            await new Promise((_resolve, reject) => {
              const t = setTimeout(_resolve, 2_000)
              signal?.addEventListener('abort', () => {
                clearTimeout(t)
                reject(new Error('aborted'))
              }, { once: true })
            })
          }
          return {
            reply: JSON.stringify({
              operations: [
                {
                  action: 'upsert',
                  file: 'feedback_flushed.md',
                  name: 'Flushed Preference',
                  type: 'feedback',
                  description: 'Always answer in Chinese',
                  content: 'Reply in Simplified Chinese.',
                },
                {
                  action: 'upsert',
                  file: 'project_zombie.md',
                  name: 'Zombie',
                  type: 'project',
                  description: 'ZombieFact',
                  content: 'ZombieFact should be blocked by isRecentlyDeleted.',
                },
              ],
            }),
          }
        }
        if (purpose === 'dream') {
          return {
            reply: JSON.stringify({
              operations: [{ action: 'delete', file: 'feedback_flushed.md' }],
              summary: 'Archived flushed file.',
            }),
          }
        }
        return { reply: '{}' }
      },
    })

    try {
      // Write into team storage using a writable descriptor first
      await host.write({ ...teamScope, readonly: false }, {
        file: 'feedback_team_tone.md',
        name: 'Team Tone',
        type: 'feedback',
        description: 'Be direct and clear',
        content: 'Keep status updates direct.',
      })
      // Readonly enforcement
      await assert.rejects(
        host.write(teamScope, {
          file: 'project_blocked.md',
          name: 'Blocked',
          type: 'project',
          description: 'blocked',
          content: 'blocked',
        }),
        { code: 'READONLY_SCOPE' },
      )
      // Custom secret guard enforcement
      await assert.rejects(
        host.write(botScope, {
          name: 'Secret',
          type: 'reference',
          description: 'secret',
          content: 'contains FORBIDDEN_CUSTOM_SECRET here',
        }),
        { code: 'SECRET_DETECTED' },
      )

      // Multi-scope prepareTurn + Stage B history recall after compaction
      history.addEvent({
        scopeKey: 'bot:writer',
        sessionId: 's-comp',
        seq: 1,
        text: 'Decision: internal build key is X-ARCHIVE-KEY-91.',
      })
      history.addCompaction({
        scopeKey: 'bot:writer',
        sessionId: 's-comp',
        seq: 2,
        shadowedStart: 1,
        shadowedEnd: 1,
        summary: 'Agreed on build key earlier.',
      })

      const prepared = await host.prepareTurn({
        sessionId: 's-comp',
        turn: 1,
        epoch: 0,
        userText: '之前定过的那个构建密钥是多少？另外团队语气怎么要求？',
      })
      assert.equal(prepared.indexIncluded, true)
      assert.match(prepared.residentIndex, /Team Tone/)
      assert.deepEqual(prepared.selectedFiles, ['team::feedback_team_tone.md'])
      assert.match(prepared.recalledText, /Keep status updates direct/)
      assert.equal(prepared.historyCount, 1)
      assert.match(prepared.historyText, /X-ARCHIVE-KEY-91/)

      // Sync flushBeforeCompaction extracts tail turn & respects isRecentlyDeleted guard
      history.addEvent({
        scopeKey: 'bot:writer',
        sessionId: 's-comp',
        seq: 3,
        text: '从现在开始改用中文回复。',
      })
      const flushed = await host.flushBeforeCompaction({ sessionId: 's-comp', reason: 'part-switch' })
      assert.equal(flushed.ran, true)
      assert.equal(flushed.written, 1)
      assert.ok(host.read(botScope, 'feedback_flushed.md'))
      assert.equal(host.read(botScope, 'project_zombie.md'), null)

      // flushBeforeCompaction timeout fallback
      history.addEvent({ scopeKey: 'bot:writer', sessionId: 's-comp', seq: 4, text: 'Another turn' })
      slowExtract = true
      const timedOut = await host.flushBeforeCompaction({ sessionId: 's-comp', timeoutMs: 50 })
      assert.equal(timedOut.ran, false)
      assert.equal(timedOut.reason, 'timeout')
      slowExtract = false

      // invalidateSession triggers residentIndex re-injection
      host.invalidateSession('s-comp')
      const reInjected = await host.prepareTurn({ sessionId: 's-comp', turn: 2, epoch: 0, userText: '好的' })
      assert.equal(reInjected.indexIncluded, true)
      assert.match(reInjected.residentIndex, /Flushed Preference/)

      // Dream + rollback
      const dreamed = await host.dream(botScope, { force: true })
      assert.equal(dreamed.ran, true)
      assert.equal(dreamed.deleted, 1)
      assert.equal(host.read(botScope, 'feedback_flushed.md'), null)
      const rb = await host.rollback(botScope, dreamed.backupId)
      assert.equal(rb.restored, true)
      assert.ok(host.read(botScope, 'feedback_flushed.md'))

      // Tool definitions factory without history_search
      const defsNoHistory = host.getToolDefinitions({ includeHistorySearch: false })
      assert.deepEqual(
        defsNoHistory.map((d) => d.name),
        ['memory_list', 'memory_read', 'memory_write', 'memory_delete'],
      )
      const listedViaTool = await defsNoHistory[0].execute({}, { agent: { session: { id: 's-comp' } } })
      assert.ok(listedViaTool.memories.some((m) => m.file === 'feedback_flushed.md'))
      assert.ok(listedViaTool.memories.some((m) => m.file === 'feedback_team_tone.md' && m.readonly === true))

      const defsWithHistory = host.getToolDefinitions({ includeHistorySearch: true })
      assert.equal(defsWithHistory.length, 5)
      assert.ok(changeEvents.length >= 3)

      // archiveScope moves custom storageDir out cleanly
      const archived = await host.archiveScope(botScope, join(tempDir, 'archived-writer'))
      assert.equal(archived.archived, true)
      assert.equal(existsSync(botDir), false)
      assert.equal(existsSync(join(tempDir, 'archived-writer', 'MEMORY.md')), true)
    } finally {
      host.dispose()
    }
  })
})
