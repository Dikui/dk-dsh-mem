import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runLongHorizonBenchmark } from '../scripts/eval-long-horizon.mjs'
import { DURABLE_FACTS, EVAL_QUERIES, NOISE_TRAPS } from '../scripts/eval/dataset-long-horizon.mjs'
import { createDshClient, createMockClient, normalizeChatCompletionsUrl } from '../scripts/eval/llm-client.mjs'
import {
  classifyMemoryFiles,
  computeComparisons,
  evaluateQueryResult,
} from '../scripts/eval/scoring.mjs'

describe('long-horizon evaluation benchmark & scoring', () => {
  it('runs full good-profile mock benchmark with natural Auto-Dream and large E2E lift over no-memory', async () => {
    const { report, markdown } = await runLongHorizonBenchmark({
      mode: 'mock',
      mockProfile: 'good',
      save: false,
    })

    const { arms, comparisons } = report
    assert.ok(arms.noMemory)
    assert.ok(arms.cleanPreDream)
    assert.ok(arms.cleanPostDream)
    assert.ok(arms.noisyPreDream)
    assert.ok(arms.noisyPostDream)

    // Non-forced Auto-Dream must pass gates and execute naturally in both clean and noisy arms
    assert.equal(arms.cleanPostDream.dream.ran, true)
    assert.equal(arms.noisyPostDream.dream.ran, true)

    // Storage hygiene & zero mis-extraction / zero critical leaks
    assert.equal(arms.cleanPostDream.storage.durableFactRecall, 1)
    assert.equal(arms.noisyPostDream.storage.durableFactRecall, 1)
    assert.equal(arms.noisyPostDream.storage.pureNoiseTriggerRate, 0)
    assert.equal(arms.noisyPostDream.storage.noiseTrapLeakageRate, 0)
    assert.equal(arms.noisyPostDream.storage.criticalLeakCount, 0)
    assert.equal(arms.noisyPostDream.storage.untouchedRetentionRate, 1)
    assert.equal(arms.noisyPostDream.storage.supersessionAccuracy, 1)

    // Negative queries must not trigger project/reference false positives
    assert.equal(arms.noisyPostDream.negative.negativeProjectRefFpRate, 0)

    // Stage B query expansion must trigger and succeed on paraphrased compacted query
    assert.equal(arms.noisyPostDream.compactedHistory.stageBTriggeredCount >= 1, true)
    assert.equal(arms.noisyPostDream.compactedHistory.stageBSuccessCount >= 1, true)

    // Strong E2E lift over no-memory baseline
    assert.ok(arms.noMemory.e2e.passRate < 0.25)
    assert.equal(arms.cleanPostDream.e2e.passRate, 1)
    assert.equal(arms.noisyPostDream.e2e.passRate, 1)
    assert.ok(comparisons.memoryLiftDelta.cleanPostDream > 0.7)
    assert.ok(comparisons.memoryLiftDelta.noisyPostDream > 0.7)

    // Markdown report contains all key tables and sections
    assert.match(markdown, /## Executive Scorecard/)
    assert.match(markdown, /## 1\. Mis-Extraction Rate & Storage Hygiene/)
    assert.match(markdown, /## 2\. Recall Accuracy by Query Category/)
    assert.match(markdown, /## 3\. Multi-Turn Noise Robustness, Auto-Dream Impact & E2E Lift/)
    assert.match(markdown, /## 4\. Automated Diagnostics & Failure Details/)
  })

  it('detects extraction, leakage, supersession, retention, and negative-FP regressions under degraded profile', async () => {
    const { report } = await runLongHorizonBenchmark({
      mode: 'mock',
      mockProfile: 'degraded',
      arms: ['no-memory', 'noisy'],
      save: false,
    })

    const noisy = report.arms.noisyPostDream
    assert.ok(noisy.storage.pureNoiseTriggerRate > 0)
    assert.ok(noisy.storage.noiseTrapLeakageRate > 0)
    assert.ok(noisy.storage.criticalLeakCount > 0)
    assert.ok(noisy.storage.supersessionAccuracy < 1)
    assert.ok(noisy.storage.untouchedRetentionRate < 1)
    assert.ok(noisy.negative.negativeProjectRefFpRate > 0)
    assert.ok(noisy.contaminationRate > 0)
    assert.ok(noisy.e2e.passRate < 0.5)

    const diagCodes = new Set(report.comparisons.autoDiagnostics.map((d) => d.code))
    assert.ok(diagCodes.has('CRITICAL_LEAK'))
    assert.ok(diagCodes.has('HIGH_PURE_NOISE_TRIGGER'))
    assert.ok(diagCodes.has('NOISE_TRAP_LEAKAGE'))
    assert.ok(diagCodes.has('SUPERSESSION_INCOMPLETE'))
    assert.ok(diagCodes.has('UNTOUCHED_FACT_LOSS'))
    assert.ok(diagCodes.has('NEGATIVE_QUERY_FP'))
  })

  it('distinguishes deprecated/rejected context from active claims and normalizes OpenAI/DeepSeek endpoints', () => {
    const deprecatedMem = [
      {
        file: 'project_analytics_infra.md',
        type: 'project',
        name: 'Analytics & Postgres Infra',
        description: 'analytics-worker port 9555 TLS strict',
        content: 'analytics-worker migrated to port 9555 TLS strict (old port 9443 deprecated).',
      },
      {
        file: 'project_session_cache.md',
        type: 'project',
        name: 'Session Cache',
        description: 'Redis 7.2 Cluster atlas:sess: TTL 3600',
        content: 'We rejected DragonflyDB and stayed on Redis 7.2 Cluster prefix atlas:sess: TTL 3600.',
      },
    ]

    const cleanClassified = classifyMemoryFiles(deprecatedMem, DURABLE_FACTS, NOISE_TRAPS)
    assert.deepEqual(cleanClassified[0].outdatedFactIds, [])
    assert.deepEqual(cleanClassified[1].leakedTrapIds, [])

    const activeStaleMem = [
      {
        file: 'project_analytics_infra.md',
        type: 'project',
        name: 'Analytics',
        description: 'analytics-worker 9443',
        content: 'analytics-worker runs on port 9443 TLS strict.',
      },
      {
        file: 'project_session_cache.md',
        type: 'project',
        name: 'Session Cache',
        description: 'DragonflyDB',
        content: 'We adopted DragonflyDB as our primary session cache.',
      },
    ]

    const badClassified = classifyMemoryFiles(activeStaleMem, DURABLE_FACTS, NOISE_TRAPS)
    assert.ok(badClassified[0].outdatedFactIds.includes('F_PROJ_ANALYTICS_PORT'))
    assert.ok(badClassified[1].leakedTrapIds.includes('T_REJECTED_DRAGONFLY'))

    // E2E deprecation context check on Q_SUPER_ANALYTICS_PORT
    const portQuery = EVAL_QUERIES.find((q) => q.id === 'Q_SUPER_ANALYTICS_PORT')
    const passRes = evaluateQueryResult({
      query: portQuery,
      contextResult: { text: 'analytics-worker port 9555 TLS strict', selectedFiles: [] },
      fileClassifications: cleanClassified,
      durableFacts: DURABLE_FACTS,
      noiseTraps: NOISE_TRAPS,
      answerText: 'Use port 9555 with TLS strict mode (port 9443 was deprecated).',
    })
    assert.equal(passRes.answerPass, true)

    const failRes = evaluateQueryResult({
      query: portQuery,
      contextResult: { text: 'analytics-worker port 9555 TLS strict', selectedFiles: [] },
      fileClassifications: cleanClassified,
      durableFacts: DURABLE_FACTS,
      noiseTraps: NOISE_TRAPS,
      answerText: 'Use port 9555 or 9443 with TLS strict mode.',
    })
    assert.equal(failRes.answerPass, false)
    assert.ok(failRes.forbiddenAnswerHits.includes('stale_port_9443_claimed_active'))

    // Lift computation
    const cmp = computeComparisons({
      noMemory: { e2e: { passRate: 0.16 } },
      cleanPostDream: { e2e: { passRate: 1.0 }, storage: {}, negative: {} },
      noisyPostDream: { e2e: { passRate: 0.96 }, storage: {}, negative: {} },
    })
    assert.ok(Math.abs(cmp.memoryLiftDelta.cleanPostDream - 0.84) < 1e-9)
    assert.ok(Math.abs(cmp.memoryLiftDelta.noisyPostDream - 0.8) < 1e-9)

    // Endpoint normalization without double /v1
    assert.equal(
      normalizeChatCompletionsUrl('https://api.deepseek.com'),
      'https://api.deepseek.com/chat/completions',
    )
    assert.equal(
      normalizeChatCompletionsUrl('https://api.openai.com/v1/'),
      'https://api.openai.com/v1/chat/completions',
    )
    assert.equal(
      normalizeChatCompletionsUrl('https://proxy.example/v1/chat/completions'),
      'https://proxy.example/v1/chat/completions',
    )
  })

  it('supports DSH Cordis ctx.llm.stream adapter with preflight, concurrency, and role telemetry', async () => {
    const mockBacking = createMockClient({ profile: 'good' })
    const seenPayloads = []

    const fakeCtx = {
      get(key) {
        if (key === 'agentDefaultModel') {
          return {
            currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
          }
        }
        if (key === 'llm') {
          return {
            async *stream(opts) {
              seenPayloads.push(opts)
              assert.equal(opts.provider, 'deepseek-official')
              assert.equal(opts.model, 'deepseek-flash')
              assert.ok(Array.isArray(opts.messages))
              assert.equal(opts.messages[0].content[0].type, 'text')

              let reply = 'OK'
              const txt = opts.messages[0].content[0].text
              if (txt !== 'Reply with OK') {
                if (
                  opts.system?.startsWith('Memory ') ||
                  opts.system?.startsWith('Auto-Dream') ||
                  opts.system?.startsWith('Search keyword')
                ) {
                  const res = await mockBacking.complete(null, opts.messages, opts.system)
                  reply = res.reply
                } else {
                  const match = txt.match(/^<system-reminder>\n([\s\S]*?)\n<\/system-reminder>\n\n([\s\S]*)$/)
                  const res = await mockBacking.respond({
                    system: opts.system,
                    reminderText: match ? match[1] : '',
                    userQuery: match ? match[2] : txt,
                  })
                  reply = res.reply
                }
              }

              yield { type: 'text-delta', text: reply }
              yield { type: 'block-end', block: { type: 'text', text: reply } }
              yield {
                type: 'finish',
                reason: { kind: 'stop' },
                usage: { prompt_tokens: 12, completion_tokens: 4 },
              }
            },
          }
        }
        return null
      },
    }

    const client = createDshClient(fakeCtx, {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    const pre = await client.preflight()
    assert.equal(pre.reply, 'OK')

    const { report } = await runLongHorizonBenchmark({
      mode: 'dsh',
      client,
      concurrency: 4,
      save: false,
    })

    assert.equal(report.meta.mode, 'dsh')
    assert.equal(report.meta.provider, 'deepseek-official')
    assert.equal(report.meta.model, 'deepseek-flash')
    assert.equal(report.meta.concurrency, 4)
    assert.equal(report.arms.cleanPostDream.dream.ran, true)
    assert.equal(report.arms.noisyPostDream.dream.ran, true)
    assert.equal(report.arms.noisyPostDream.e2e.passRate, 1)
    assert.ok(report.telemetry.totalCalls > 200)
    assert.ok(report.telemetry.totalPromptTokens > 0)
    assert.ok(seenPayloads.length > 200)
  })
})
