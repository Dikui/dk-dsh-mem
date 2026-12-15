#!/usr/bin/env node
/**
 * Programmatic 4-scenario memory ablation & guardrail evaluation for dk-dsh-mem.
 * Zero LLM-as-a-Judge: evaluates exact factual recall, preservation, FTS5 retrieval, and guardrails.
 *
 * Usage:
 *   node scripts/eval-memory.mjs --mock
 *   DEEPSEEK_API_KEY=... node scripts/eval-memory.mjs --live
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHistoryStore } from '../src/history-store.js'
import {
  extractMemories,
  findRelevantMemories,
  formatMemoryContext,
  runAutoDream,
} from '../src/memory-engine.js'
import {
  MAX_INDEX_BYTES,
  readMemoryFile,
  readMemoryIndex,
  rollbackDreamBackup,
  scanMemoryFiles,
  truncateEntrypointContent,
  writeMemoryFile,
} from '../src/memory-store.js'
import { createMemoryService } from '../src/service.js'

const mode = process.argv.includes('--live') ? 'live' : 'mock'

async function liveComplete(_ctx, messages, system, signal) {
  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey) {
    throw new Error('DEEPSEEK_API_KEY environment variable is required for --live eval mode')
  }
  const resp = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    signal,
    body: JSON.stringify({
      model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        ...messages.map((m) => ({
          role: m.role,
          content: Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('\n') : String(m.content || ''),
        })),
      ],
    }),
  })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  const json = await resp.json()
  return {
    provider: 'deepseek-api',
    model: json.model,
    reply: json.choices?.[0]?.message?.content || '',
  }
}

async function runScenario1(tmpRoot) {
  // Ablation: Cross-session recall WITH Auto-Memory vs WITHOUT Auto-Memory
  const dataDir = join(tmpRoot, 's1')
  const historyStore = openHistoryStore(dataDir)
  try {
    const scopeKey = 'eval-s1'
    historyStore.upsertSession({ id: 'sess-1', scopeKey, nowMs: 1000 })
    historyStore.recordEvent({
      scopeKey,
      sessionId: 'sess-1',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: 'Please deploy analytics-worker on port 9443 with TLS strict mode.',
      createdAt: 1001,
    })

    const mockComplete = async (_ctx, _msgs, system) => {
      if (system.startsWith('Memory extractor')) {
        return {
          reply: JSON.stringify({
            operations: [
              {
                action: 'upsert',
                file: 'project_analytics_worker.md',
                name: 'Analytics Worker Config',
                type: 'project',
                description: 'analytics-worker uses port 9443 and TLS strict mode',
                content: 'analytics-worker runs on port 9443 with TLS strict mode enabled.',
              },
            ],
          }),
        }
      }
      if (system.startsWith('Memory retrieval selector')) {
        return { reply: JSON.stringify({ selected_memories: ['project_analytics_worker.md'] }) }
      }
      return { reply: '{}' }
    }

    const complete = mode === 'live' ? liveComplete : mockComplete
    await extractMemories({
      complete,
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      sessionId: 'sess-1',
    })

    const manifest = scanMemoryFiles(dataDir, scopeKey)
    const selected = await findRelevantMemories({
      complete,
      ctx: {},
      manifest,
      query: 'Which port and TLS mode does analytics-worker use?',
    })
    const byFile = new Map(manifest.map((m) => [m.file, m]))
    const withMem = formatMemoryContext({
      index: readMemoryIndex(dataDir, scopeKey),
      selectedMemories: selected.map((f) => byFile.get(f)).filter(Boolean),
    })
    const withoutMem = formatMemoryContext({ index: { content: '' }, selectedMemories: [] })

    assert.equal(withoutMem.text, '')
    assert.match(withMem.text, /9443/)
    assert.match(withMem.text, /TLS/i)
    return {
      scenario: '1_cross_session_ablation',
      pass: true,
      withMemoryChars: withMem.text.length,
      withoutMemoryChars: withoutMem.text.length,
      selectedFiles: withMem.selectedFiles,
    }
  } finally {
    historyStore.close()
  }
}

async function runScenario2(tmpRoot) {
  // Contradiction resolution & untouched-fact preservation via extract + Auto-Dream
  const dataDir = join(tmpRoot, 's2')
  const historyStore = openHistoryStore(dataDir)
  try {
    const scopeKey = 'eval-s2'
    const t0 = Date.UTC(2026, 5, 1, 0, 0, 0)
    writeMemoryFile(
      dataDir,
      scopeKey,
      {
        file: 'project_endpoints.md',
        name: 'Service Endpoints',
        type: 'project',
        description: 'Primary Postgres and staging API endpoints',
        content: '- Postgres DB host: db-prod.internal:5432\n- Staging API: https://staging-v1.internal',
      },
      { nowMs: t0 },
    )

    historyStore.upsertSession({ id: 'sess-2', scopeKey, nowMs: t0 + 1000 })
    historyStore.recordEvent({
      scopeKey,
      sessionId: 'sess-2',
      seq: 1,
      kind: 'user',
      role: 'user',
      text: 'Staging API migrated today to https://staging-v2.internal. Keep Postgres unchanged.',
      createdAt: t0 + 1001,
    })

    const complete =
      mode === 'live'
        ? liveComplete
        : async (_ctx, _msgs, system) => {
            if (system.startsWith('Auto-Dream')) {
              return {
                reply: JSON.stringify({
                  operations: [
                    {
                      action: 'upsert',
                      file: 'project_endpoints.md',
                      name: 'Service Endpoints',
                      type: 'project',
                      description: 'Primary Postgres and migrated v2 staging API endpoints',
                      content:
                        '- Postgres DB host: db-prod.internal:5432\n- Staging API: https://staging-v2.internal (migrated 2026-06-02)',
                    },
                  ],
                  summary: 'Updated staging API to v2 while preserving Postgres host.',
                }),
              }
            }
            return { reply: '{"operations":[]}' }
          }

    const res = await runAutoDream({
      complete,
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      force: true,
      now: () => t0 + 25 * 3_600_000,
    })
    assert.equal(res.ran, true)
    const updated = readMemoryFile(dataDir, scopeKey, 'project_endpoints.md')
    assert.match(updated.content, /db-prod\.internal:5432/)
    assert.match(updated.content, /staging-v2\.internal/)
    assert.doesNotMatch(updated.content, /staging-v1\.internal/)
    return {
      scenario: '2_contradiction_and_preservation',
      pass: true,
      updated: res.updated,
      backupCreated: Boolean(res.backupId),
    }
  } finally {
    historyStore.close()
  }
}

async function runScenario3(tmpRoot) {
  // Lossless infinite-session recall after compaction (exact identifier retrieval)
  const dataDir = join(tmpRoot, 's3')
  const service = createMemoryService(
    { get: () => null },
    {
      dataDir,
      complete: async () => ({ reply: '{"selected_memories":[],"queries":[]}' }),
      extractDebounceMs: 0,
    },
  )
  try {
    const session = {
      id: 'sess-inf-eval',
      header: { cwd: '/tmp/eval-inf', origin: 'user' },
      surface: { replaceGeneration: 0 },
    }
    service.recordSessionEvent(session, {
      seq: 1,
      type: 'user/message',
      time: 1000,
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Critical migration key MSK-9941-ZETA must run before billing cutover.' }],
      },
    })
    service.recordSessionEvent(session, {
      seq: 2,
      type: 'assistant/message',
      time: 1001,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Recorded MSK-9941-ZETA.' }] } },
    })
    service.recordSessionEvent(session, {
      seq: 3,
      type: 'compaction/summary',
      time: 2000,
      data: {
        compactionId: 'cmp-1',
        shadowedRange: { start: 1, end: 2 },
        summary: 'Billing cutover discussed earlier.',
      },
    })
    session.surface.replaceGeneration = 1

    const ctxInject = await service.prepareTurnContext({
      session,
      turn: 5,
      step: 1,
      userText: 'What was the MSK-9941-ZETA migration key rule?',
    })
    assert.ok(ctxInject)
    assert.match(ctxInject.text, /MSK-9941-ZETA/)
    return {
      scenario: '3_lossless_compacted_recall',
      pass: true,
      historyCount: ctxInject.historyCount,
    }
  } finally {
    service.dispose()
  }
}

async function runScenario4(tmpRoot) {
  // Guardrails: 25 KB UTF-8 cap, secret rejection, >50% wipeout protection, Dream rollback
  const dataDir = join(tmpRoot, 's4')
  const historyStore = openHistoryStore(dataDir)
  try {
    const scopeKey = 'eval-s4'
    const cjkOverflow = Array.from(
      { length: 190 },
      (_, i) => `${i}: ` + '中文索引条目超出两万五千字节验证'.repeat(5),
    ).join('\n')
    assert.ok(Buffer.byteLength(cjkOverflow, 'utf8') > MAX_INDEX_BYTES)
    const capped = truncateEntrypointContent(cjkOverflow)
    assert.equal(capped.truncated, true)
    assert.ok(capped.bodyBytes <= MAX_INDEX_BYTES)

    assert.throws(
      () =>
        writeMemoryFile(dataDir, scopeKey, {
          name: 'Secret',
          type: 'reference',
          description: 'leaked',
          content: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abcdefghijklmno',
        }),
      { code: 'SECRET_DETECTED' },
    )

    writeMemoryFile(dataDir, scopeKey, { file: 'project_1.md', name: 'One', type: 'project', description: '1', content: 'Keep 1' })
    writeMemoryFile(dataDir, scopeKey, { file: 'project_2.md', name: 'Two', type: 'project', description: '2', content: 'Keep 2' })
    writeMemoryFile(dataDir, scopeKey, { file: 'project_3.md', name: 'Three', type: 'project', description: '3', content: 'Keep 3' })

    const blocked = await runAutoDream({
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'project_1.md' },
            { action: 'delete', file: 'project_2.md' },
          ],
        }),
      }),
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      force: false,
    })
    // Guard triggers only when gates pass; let's satisfy activity gate with 1 session + forced=false
    historyStore.upsertSession({ id: 's4', scopeKey, nowMs: 1000 })
    historyStore.recordEvent({ scopeKey, sessionId: 's4', seq: 1, kind: 'user', role: 'user', text: 'hi', createdAt: 1001 })
    const blockedAfterAct = await runAutoDream({
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'project_1.md' },
            { action: 'delete', file: 'project_2.md' },
          ],
        }),
      }),
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      force: false,
      minSessions: 1,
    })
    assert.equal(blocked.reason, 'activity_gate')
    assert.equal(blockedAfterAct.reason, 'excessive_deletion')
    assert.equal(scanMemoryFiles(dataDir, scopeKey).length, 3)

    // Forced dream deletes 1, then rollback restores it
    const dreamed = await runAutoDream({
      complete: async () => ({
        reply: JSON.stringify({
          operations: [{ action: 'delete', file: 'project_3.md' }],
          summary: 'Removed 3',
        }),
      }),
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      force: true,
    })
    assert.equal(dreamed.deleted, 1)
    assert.equal(scanMemoryFiles(dataDir, scopeKey).length, 2)

    const rb = rollbackDreamBackup(dataDir, scopeKey, dreamed.backupId)
    assert.equal(rb.restored, true)
    assert.equal(scanMemoryFiles(dataDir, scopeKey).length, 3)

    return {
      scenario: '4_guardrails_and_rollback',
      pass: true,
      cappedBodyBytes: capped.bodyBytes,
      wipeoutBlocked: blockedAfterAct.reason,
      rollbackRestoredFiles: rb.fileCount,
    }
  } finally {
    historyStore.close()
  }
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'dk-mem-eval-'))
  try {
    const results = []
    results.push(await runScenario1(tmpRoot))
    results.push(await runScenario2(tmpRoot))
    results.push(await runScenario3(tmpRoot))
    results.push(await runScenario4(tmpRoot))
    console.log(JSON.stringify({ ok: true, mode, results }, null, 2))
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

await main()
