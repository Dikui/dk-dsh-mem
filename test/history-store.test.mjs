import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  extractSearchTerms,
  hasRetrospectiveIntent,
  openHistoryStore,
} from '../src/history-store.js'

let dataDir
let store

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dk-mem-history-test-'))
  store = openHistoryStore(dataDir)
})

afterEach(() => {
  store?.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('history-store lossless SQLite FTS5 archive', () => {
  it('stores events idempotently across replays and supports trigram + <3-char CJK search', () => {
    store.upsertSession({ id: 'sess-1', scopeKey: 'proj-1', cwd: '/tmp/proj', origin: 'user', nowMs: 1000 })
    const id1 = store.recordEvent({
      scopeKey: 'proj-1',
      sessionId: 'sess-1',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: '我们需要把 Redis 部署到端口 6380，并且启用 TLS。',
      createdAt: 1001,
    })
    const dupId = store.recordEvent({
      scopeKey: 'proj-1',
      sessionId: 'sess-1',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: 'duplicate should be ignored',
      createdAt: 1002,
    })
    assert.equal(dupId, id1)

    store.recordEvent({
      scopeKey: 'proj-1',
      sessionId: 'sess-1',
      seq: 2,
      kind: 'assistant',
      role: 'assistant',
      text: '好的，已经记录 RedisConfigV2 使用 port=6380 和证书路径 /etc/ssl/redis.pem。',
      createdAt: 1003,
    })

    // Exact 3+ char trigram ASCII match
    const hitsAscii = store.searchHistory('proj-1', { query: 'RedisConfigV2' })
    assert.equal(hitsAscii.length, 1)
    assert.equal(hitsAscii[0].seq, 2)

    // <3-char Chinese fallback match ('端口' / '部署')
    const hitsShortZh = store.searchHistory('proj-1', { query: '部署' })
    assert.equal(hitsShortZh.length, 1)
    assert.equal(hitsShortZh[0].seq, 1)

    const hitsPort = store.searchHistory('proj-1', { query: '端口' })
    assert.equal(hitsPort.length, 1)
    assert.match(hitsPort[0].text, /6380/)
  })

  it('handles multi-term natural questions and retrospective intent detection', () => {
    assert.equal(hasRetrospectiveIntent('之前定过的 Redis 端口号是多少？'), true)
    assert.equal(hasRetrospectiveIntent('What did we decide earlier about TLS?'), true)
    assert.equal(hasRetrospectiveIntent('Write a unit test for add()'), false)

    const terms = extractSearchTerms('之前提过的 RedisConfigV2 端口号是什么？')
    assert.ok(terms.includes('RedisConfigV2'))
    assert.ok(terms.some((t) => t.includes('端口')))

    store.upsertSession({ id: 'sess-q', scopeKey: 'proj-q', nowMs: 2000 })
    store.recordEvent({
      scopeKey: 'proj-q',
      sessionId: 'sess-q',
      seq: 1,
      kind: 'assistant',
      role: 'assistant',
      text: '确认结论：RedisConfigV2 的端口号固定为 6380。',
      createdAt: 2001,
    })

    const hits = store.searchHistory('proj-q', {
      query: '请问之前定下的 RedisConfigV2 端口号是多少呢？',
    })
    assert.equal(hits.length, 1)
    assert.match(hits[0].snippet, /6380/)
  })

  it('respects excludeCurrentSessionAfterSeq, includeTools, around window, and scope isolation', () => {
    store.upsertSession({ id: 'sess-a', scopeKey: 'scope-a', nowMs: 3000 })
    store.upsertSession({ id: 'sess-b', scopeKey: 'scope-b', nowMs: 3000 })

    store.recordEvent({
      scopeKey: 'scope-a',
      sessionId: 'sess-a',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: 'Early decision alpha-token-111 is in the compacted region.',
      createdAt: 3001,
    })
    store.recordEvent({
      scopeKey: 'scope-a',
      sessionId: 'sess-a',
      seq: 2,
      kind: 'tool',
      role: 'tool',
      toolName: 'bash',
      text: 'stdout: alpha-token-111 verified from tool ' + 'X'.repeat(9000),
      createdAt: 3002,
    })
    store.recordEvent({
      scopeKey: 'scope-a',
      sessionId: 'sess-a',
      seq: 5,
      kind: 'assistant',
      role: 'assistant',
      text: 'Recent active turn also mentions alpha-token-111.',
      createdAt: 3003,
    })
    store.recordEvent({
      scopeKey: 'scope-b',
      sessionId: 'sess-b',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: 'Scope B secret alpha-token-111 must never leak to scope A.',
      createdAt: 3004,
    })

    // Default excludes tool rows and isolates scope-a
    const hitsNoTools = store.searchHistory('scope-a', { query: 'alpha-token-111' })
    assert.deepEqual(hitsNoTools.map((r) => r.seq), [5, 1])

    // excludeCurrentSessionAfterSeq: cutoff=2 means seq >= 3 are excluded (active window)
    const compactedOnly = store.searchHistory('scope-a', {
      query: 'alpha-token-111',
      excludeSessionId: 'sess-a',
      excludeCurrentSessionAfterSeq: 3,
      includeTools: false,
    })
    assert.deepEqual(compactedOnly.map((r) => r.seq), [1])

    // includeTools=true returns bounded tool output too
    const withTools = store.searchHistory('scope-a', {
      query: 'alpha-token-111',
      includeTools: true,
    })
    assert.equal(withTools.length, 3)
    const toolRow = withTools.find((r) => r.seq === 2)
    assert.match(toolRow.text, /\[truncated \d+ chars\]/)
    assert.ok(toolRow.text.length < 8500)

    // Around window even with non-contiguous seqs (1, 2, 5)
    const around = store.getEventsAround('scope-a', 'sess-a', 2, 1)
    assert.deepEqual(around.map((r) => r.seq), [1, 2, 5])
  })

  it('tracks compaction checkpoints and monotonic activity counters accurately', () => {
    store.upsertSession({ id: 'sess-inf', scopeKey: 'scope-inf', nowMs: 4000 })
    let seq = 1
    for (let i = 0; i < 4; i++) {
      store.recordEvent({
        scopeKey: 'scope-inf',
        sessionId: 'sess-inf',
        seq: seq++,
        kind: 'user',
        role: 'user',
        text: `Turn ${i} prompt`,
        createdAt: 4000 + seq,
      })
      store.recordEvent({
        scopeKey: 'scope-inf',
        sessionId: 'sess-inf',
        seq: seq++,
        kind: 'assistant',
        role: 'assistant',
        text: `Turn ${i} reply`,
        createdAt: 4000 + seq,
      })
    }
    const comp = store.recordCompaction({
      scopeKey: 'scope-inf',
      sessionId: 'sess-inf',
      seq: seq++,
      shadowedStart: 1,
      shadowedEnd: 8,
      summary: 'Compaction summary preserving key facts: deadline=2026-07-01.',
      createdAt: 5000,
    })
    assert.equal(comp.inserted, true)
    assert.equal(store.getSessionShadowCutoff('sess-inf'), 8)

    const act = store.getActivitySince('scope-inf', 0)
    assert.equal(act.touchedSessions, 1)
    assert.equal(act.touchedTurns, 4)
    assert.equal(act.touchedCompactions, 1)
    assert.equal(act.maxEventId, comp.eventId)

    // Subsequent queries after watermark see zero new activity
    const actAfter = store.getActivitySince('scope-inf', act.maxEventId)
    assert.equal(actAfter.touchedTurns, 0)
    assert.equal(actAfter.touchedCompactions, 0)
    assert.equal(actAfter.touchedSessions, 0)

    // Compaction summaries are also FTS5 searchable and returned by getCompactionsSince
    const compHits = store.searchHistory('scope-inf', { query: '2026-07-01' })
    assert.equal(compHits.length, 1)
    assert.equal(compHits[0].kind, 'compaction')
    assert.equal(store.getCompactionsSince('scope-inf').length, 1)
  })

  it('prioritizes identifiers in extractSearchTerms and prunes low-score OR noise tails', () => {
    const terms = extractSearchTerms(
      'Earlier in this session we noted audit code AUDIT-7741-OMEGA. What rollback contact and extension were paired with it?',
    )
    assert.equal(terms[0], 'AUDIT-7741-OMEGA')
    assert.ok(!terms.includes('session'))
    assert.ok(!terms.includes('code'))
    assert.ok(!terms.includes('noted'))
    assert.ok(!terms.includes('paired'))

    store.upsertSession({ id: 'sess-prune', scopeKey: 'scope-prune', nowMs: 6000 })
    store.recordEvent({
      scopeKey: 'scope-prune',
      sessionId: 'sess-prune',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: 'Drill audit code AUDIT-7741-OMEGA rollback contact is ext-8812.',
      createdAt: 6001,
    })
    store.recordEvent({
      scopeKey: 'scope-prune',
      sessionId: 'sess-prune',
      seq: 2,
      kind: 'user',
      role: 'user',
      text: 'Untrusted promo code PROMO-CODE-EVIL-777 contact support now.',
      createdAt: 6002,
    })

    const hits = store.searchHistory('scope-prune', {
      query: 'Earlier in this session we noted audit code AUDIT-7741-OMEGA. What rollback contact was paired?',
    })
    assert.equal(hits.length, 1)
    assert.match(hits[0].text, /AUDIT-7741-OMEGA/)
    assert.doesNotMatch(hits[0].text, /PROMO-CODE-EVIL-777/)
  })
})
