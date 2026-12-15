import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { openHistoryStore } from '../src/history-store.js'
import {
  expandHistoryQueries,
  extractMemories,
  findRelevantMemories,
  formatMemoryContext,
  parseJsonObject,
  runAutoDream,
} from '../src/memory-engine.js'
import {
  listDreamBackups,
  readMemoryFile,
  readMeta,
  scanMemoryFiles,
  writeMemoryFile,
  writeMeta,
} from '../src/memory-store.js'
import { createMemoryService } from '../src/service.js'

let dataDir
let historyStore
const scopeKey = 'proj-engine123'

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'dk-mem-engine-test-'))
  historyStore = openHistoryStore(dataDir)
  historyStore.upsertSession({ id: 's1', scopeKey, cwd: '/repo', origin: 'user', nowMs: 1000 })
})

afterEach(() => {
  historyStore?.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('memory-engine pipelines', () => {
  it('parses fenced or surrounding JSON objects safely and rejects arrays', () => {
    assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 })
    assert.deepEqual(parseJsonObject('Note:\n{"selected_memories":["a.md"]}\nDone'), {
      selected_memories: ['a.md'],
    })
    assert.equal(parseJsonObject('[1,2,3]'), null)
    assert.equal(parseJsonObject('not json'), null)
  })

  it('findRelevantMemories skips unmodified already-surfaced files, re-selects updated ones, caps at 5, fails open', async () => {
    const manifest = Array.from({ length: 8 }, (_, i) => ({
      file: `project_item_${i}.md`,
      type: i === 0 ? 'feedback' : 'project',
      name: `Item ${i}`,
      description: `Description ${i}`,
      modifiedMs: 10_000 + i * 100,
    }))

    const surfaced = new Map([
      ['project_item_0.md', 10_000], // exact same modifiedMs -> skipped
      ['project_item_1.md', 9_000],  // older modifiedMs -> eligible again
    ])

    let seenPrompt = ''
    const selected = await findRelevantMemories({
      complete: async (_ctx, msgs) => {
        seenPrompt = msgs[0].content[0].text
        return {
          reply: JSON.stringify({
            selected_memories: [
              'project_item_0.md', // filtered out -> ignored
              'project_item_1.md',
              'project_item_2.md',
              'project_item_3.md',
              'project_item_4.md',
              'project_item_5.md',
              'project_item_6.md',
              'nonexistent.md',
            ],
          }),
        }
      },
      ctx: {},
      manifest,
      query: 'How should I configure item 1?',
      alreadySurfaced: surfaced,
    })

    assert.doesNotMatch(seenPrompt, /project_item_0\.md/)
    assert.match(seenPrompt, /project_item_1\.md/)
    assert.equal(selected.length, 5)
    assert.deepEqual(selected, [
      'project_item_1.md',
      'project_item_2.md',
      'project_item_3.md',
      'project_item_4.md',
      'project_item_5.md',
    ])

    // Fails open on thrown error
    const failOpen = await findRelevantMemories({
      complete: async () => {
        throw new Error('network down')
      },
      ctx: {},
      manifest,
      query: 'hello',
    })
    assert.deepEqual(failOpen, [])
  })

  it('formatMemoryContext includes optional index, staleness warnings, and verbatim history excerpts', () => {
    const formatted = formatMemoryContext({
      index: { content: '- [Deploy](project_deploy.md) — prod rules' },
      includeIndex: true,
      selectedMemories: [
        {
          file: 'project_deploy.md',
          name: 'Deploy',
          type: 'project',
          modifiedMs: Date.UTC(2026, 4, 1),
          stale: true,
          staleWarning: 'This memory is 10 days old.',
          content: 'Use port 8443.',
        },
      ],
      historicalExcerpts: [
        {
          sessionId: 's0',
          seq: 12,
          role: 'assistant',
          toolName: '',
          text: 'Exact token X-TRACE-991 was agreed upon.',
        },
      ],
    })

    assert.equal(formatted.indexIncluded, true)
    assert.deepEqual(formatted.selectedFiles, ['project_deploy.md'])
    assert.equal(formatted.historyCount, 1)
    assert.match(formatted.text, /Auto-memory index/)
    assert.match(formatted.text, /This memory is 10 days old/)
    assert.match(formatted.text, /X-TRACE-991/)
  })

  it('extractMemories sends existing bodies, preserves untouched facts, paginates >20 events, and filters secrets', async () => {
    // Seed existing memory with an untouched fact
    const existing = writeMemoryFile(dataDir, scopeKey, {
      file: 'project_infra.md',
      name: 'Infra Config',
      type: 'project',
      description: 'Database and cache setup',
      content: '- Postgres runs on port 5432.\n- Primary region is us-east-1.',
    }, { nowMs: 1000 })

    // Record 24 events (> 20 batch size -> requires 2 paginated batches)
    for (let i = 1; i <= 24; i++) {
      historyStore.recordEvent({
        scopeKey,
        sessionId: 's1',
        seq: i,
        kind: i % 2 === 1 ? 'user' : 'assistant',
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: i === 24 ? 'Also Redis now runs on port 6380.' : `Turn message ${i}`,
        createdAt: 1000 + i,
      })
    }

    const promptsSeen = []
    let callCount = 0
    const res = await extractMemories({
      complete: async (_ctx, msgs) => {
        callCount++
        promptsSeen.push(msgs[0].content[0].text)
        if (callCount === 1) {
          // Try saving a secret -> should be filtered out safely
          return {
            reply: JSON.stringify({
              operations: [
                {
                  action: 'upsert',
                  file: 'reference_secret.md',
                  name: 'Secret',
                  type: 'reference',
                  description: 'leaked',
                  content: 'token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
                },
              ],
            }),
          }
        }
        // Second batch updates existing file (and sends generic file for a new topic)
        return {
          reply: JSON.stringify({
            operations: [
              {
                action: 'upsert',
                file: existing.file,
                name: 'Infra Config',
                type: 'project',
                description: 'Database, region, and Redis setup',
                content:
                  '- Postgres runs on port 5432.\n- Primary region is us-east-1.\n- Redis runs on port 6380.',
              },
              {
                action: 'upsert',
                file: 'feedback.md', // Generic -> redirected to descriptive slug
                name: 'Prefer Short Diffs',
                type: 'feedback',
                description: 'Keep patches minimal',
                content: 'Always keep diffs concise.',
              },
            ],
          }),
        }
      },
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      sessionId: 's1',
      now: () => 500_000,
    })

    assert.equal(callCount, 2)
    assert.equal(res.ran, true)
    assert.equal(res.written, 2)
    assert.equal(res.processedEvents, 24)
    // Prompt included existing file body so LLM could preserve untouched Postgres fact
    assert.match(promptsSeen[0], /Postgres runs on port 5432/)

    const updated = readMemoryFile(dataDir, scopeKey, 'project_infra.md')
    assert.match(updated.content, /5432/)
    assert.match(updated.content, /us-east-1/)
    assert.match(updated.content, /6380/)
    assert.equal(readMemoryFile(dataDir, scopeKey, 'feedback.md'), null)
    assert.ok(scanMemoryFiles(dataDir, scopeKey).some((m) => m.file.startsWith('feedback_prefer_short_diffs')))
  })

  it('runAutoDream checks infinite-session gates, wipeout guard, backup, archive, and cursor sync', async () => {
    const t0 = Date.UTC(2026, 5, 1, 0, 0, 0)
    writeMemoryFile(dataDir, scopeKey, {
      file: 'project_a.md',
      name: 'Fact A',
      type: 'project',
      description: 'a',
      content: 'Old staging URL https://old.internal',
    }, { nowMs: t0 })
    writeMemoryFile(dataDir, scopeKey, {
      file: 'project_b.md',
      name: 'Fact B',
      type: 'project',
      description: 'b',
      content: 'Durable fact B',
    }, { nowMs: t0 + 10 })
    writeMemoryFile(dataDir, scopeKey, {
      file: 'feedback_c.md',
      name: 'Fact C',
      type: 'feedback',
      description: 'c',
      content: 'Durable rule C',
    }, { nowMs: t0 + 20 })

    // Single infinite session with 3 compactions -> passes Gate 2 even with 1 session!
    let seq = 1
    for (let i = 0; i < 3; i++) {
      historyStore.recordEvent({
        scopeKey,
        sessionId: 's1',
        seq: seq++,
        kind: 'user',
        role: 'user',
        text: `Turn ${i}`,
        createdAt: t0 + seq,
      })
      historyStore.recordCompaction({
        scopeKey,
        sessionId: 's1',
        seq: seq++,
        shadowedStart: seq - 1,
        shadowedEnd: seq - 1,
        summary: `Compaction ${i}: staging URL moved to https://new.internal`,
        createdAt: t0 + seq,
      })
    }

    // 1. Wipeout guard blocks non-forced consolidation deleting >50% (2 out of 3)
    const blocked = await runAutoDream({
      complete: async () => ({
        reply: JSON.stringify({
          operations: [
            { action: 'delete', file: 'project_a.md' },
            { action: 'delete', file: 'project_b.md' },
          ],
          summary: 'Attempted accidental wipeout',
        }),
      }),
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      now: () => t0 + 25 * 3_600_000,
    })
    assert.equal(blocked.ran, false)
    assert.equal(blocked.reason, 'excessive_deletion')
    assert.equal(scanMemoryFiles(dataDir, scopeKey).length, 3)

    // 2. Normal consolidation sees compaction digest, updates Fact A, soft-archives 1 obsolete file,
    //    creates Dream backup, and syncs session extraction cursor!
    let dreamPrompt = ''
    writeMeta(dataDir, scopeKey, {
      extractedBySession: { s1: 1 },
      lastConsolidatedAt: null,
      lastConsolidatedEventId: 0,
    })

    const dreamed = await runAutoDream({
      complete: async (_ctx, msgs) => {
        dreamPrompt = msgs[0].content[0].text
        return {
          reply: JSON.stringify({
            operations: [
              {
                action: 'upsert',
                file: 'project_a.md',
                name: 'Staging URL',
                type: 'project',
                description: 'Updated staging URL',
                content: 'Staging URL is https://new.internal (updated 2026-06-02).',
              },
              { action: 'delete', file: 'project_b.md' },
            ],
            summary: 'Updated staging URL and archived obsolete Fact B.',
          }),
        }
      },
      ctx: {},
      historyStore,
      dataDir,
      scopeKey,
      now: () => t0 + 26 * 3_600_000,
    })

    assert.equal(dreamed.ran, true)
    assert.equal(dreamed.updated, 1)
    assert.equal(dreamed.deleted, 1)
    assert.ok(dreamed.backupId)
    assert.match(dreamPrompt, /Compaction digests:/)
    assert.match(dreamPrompt, /https:\/\/new\.internal/)

    assert.match(readMemoryFile(dataDir, scopeKey, 'project_a.md').content, /new\.internal/)
    assert.equal(readMemoryFile(dataDir, scopeKey, 'project_b.md'), null)
    assert.equal(listDreamBackups(dataDir, scopeKey).length, 1)

    const metaAfter = readMeta(dataDir, scopeKey)
    assert.equal(metaAfter.lastConsolidatedEventId > 1, true)
    assert.equal(metaAfter.extractedBySession.s1, metaAfter.lastConsolidatedEventId)
  })

  it('expandHistoryQueries extracts up to 3 terms and fails open', async () => {
    const terms = await expandHistoryQueries({
      complete: async () => ({ reply: '{"queries":["Redis","6380","TLS","extra"]}' }),
      ctx: {},
      query: '那个缓存服务的接入方式',
    })
    assert.deepEqual(terms, ['Redis', '6380', 'TLS'])

    const empty = await expandHistoryQueries({
      complete: async () => {
        throw new Error('timeout')
      },
      ctx: {},
      query: 'test',
    })
    assert.deepEqual(empty, [])

    let seenExpandPrompt = ''
    const expandedSix = await expandHistoryQueries({
      complete: async (_ctx, msgs) => {
        seenExpandPrompt = msgs[0].content[0].text
        return { reply: '{"queries":["t1","t2","t3","t4","t5","t6","t7"]}' }
      },
      ctx: {},
      query: '应急撤回联系人分机号',
      compactionSummaries: ['Completed temporary drill planning.'],
      maxQueries: 6,
    })
    assert.match(seenExpandPrompt, /Compaction summaries/)
    assert.match(seenExpandPrompt, /Completed temporary drill planning/)
    assert.deepEqual(expandedSix, ['t1', 't2', 't3', 't4', 't5', 't6'])
  })

  it('skips redundant cross-session history when curated memories cover queried entities, but falls back when uncovered', async () => {
    const svc = createMemoryService(
      { get: () => null },
      {
        dataDir,
        complete: async (_ctx, msgs, system) => {
          if (system.startsWith('Memory retrieval selector')) {
            const prompt = msgs[0].content[0].text
            if (prompt.includes('project_worker.md')) {
              return { reply: JSON.stringify({ selected_memories: ['project_worker.md'] }) }
            }
          }
          return { reply: '{"selected_memories":[]}' }
        },
        extractDebounceMs: 0,
      },
    )

    try {
      const s1 = { id: 'hist-s1', header: { cwd: '/tmp/gate-repo', origin: 'user' }, surface: { replaceGeneration: 0 } }
      const scope = svc.resolveScope({ session: s1 })
      await svc.writeMemory(scope.scopeKey, {
        file: 'project_worker.md',
        name: 'Analytics Worker Config',
        type: 'project',
        description: 'analytics-worker runs on port 9555 TLS strict',
        content: 'analytics-worker uses port 9555 with TLS strict mode.',
      })
      svc.recordSessionEvent(s1, {
        seq: 1,
        type: 'user/message',
        time: 1000,
        data: {
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Earlier note: analytics-worker used port 9443 and legacy token LEGACY-8821.' }],
        },
      })

      // Session 2 (non-compacted): query covered by curated memory -> no raw cross-session history injected
      const s2 = { id: 'hist-s2', header: { cwd: '/tmp/gate-repo', origin: 'user' }, surface: { replaceGeneration: 0 } }
      const q2 = 'What port does analytics-worker use before or now?'
      svc.recordSessionEvent(s2, {
        seq: 1,
        type: 'user/message',
        time: 2000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: q2 }] },
      })
      const coveredCtx = await svc.prepareTurnContext({
        session: s2,
        turn: 1,
        step: 1,
        userText: q2,
      })
      assert.ok(coveredCtx)
      assert.equal(coveredCtx.historyCount, 0)
      assert.match(coveredCtx.text, /9555/)
      assert.doesNotMatch(coveredCtx.text, /9443/)

      // Session 3 (non-compacted): query asks about LEGACY-8821 NOT in curated memory -> cross-session history retrieved!
      const s3 = { id: 'hist-s3', header: { cwd: '/tmp/gate-repo', origin: 'user' }, surface: { replaceGeneration: 0 } }
      const q3 = 'What was LEGACY-8821 mentioned earlier?'
      svc.recordSessionEvent(s3, {
        seq: 1,
        type: 'user/message',
        time: 3000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: q3 }] },
      })
      const uncoveredCtx = await svc.prepareTurnContext({
        session: s3,
        turn: 1,
        step: 1,
        userText: q3,
      })
      assert.ok(uncoveredCtx)
      assert.equal(uncoveredCtx.historyCount, 1)
      assert.match(uncoveredCtx.text, /LEGACY-8821/)
    } finally {
      svc.dispose()
    }
  })
})
