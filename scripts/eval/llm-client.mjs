/**
 * LLM client abstraction for long-horizon dk-dsh-mem evaluation.
 *
 * Supports:
 * - Live OpenAI-compatible & DeepSeek HTTP endpoints (`createLiveClient`)
 * - Native DSH runtime Cordis `ctx.llm.stream` adapter (`createDshClient`)
 * - Deterministic heuristic mock simulator (`createMockClient`, profile: 'good' | 'degraded')
 *   that strictly derives behavior from injected prompt/reminder inputs (zero answer leaking
 *   into the no-memory baseline).
 */

const ROLE_NAMES = ['extractor', 'selector', 'dream', 'expander', 'responder']

function emptyTelemetry() {
  const byRole = {}
  for (const role of ROLE_NAMES) {
    byRole[role] = {
      calls: 0,
      errors: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalLatencyMs: 0,
    }
  }
  return byRole
}

function summarizeTelemetry(byRole) {
  let totalCalls = 0
  let totalErrors = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalLatencyMs = 0
  const cloned = {}
  for (const [role, stats] of Object.entries(byRole)) {
    cloned[role] = { ...stats }
    totalCalls += stats.calls
    totalErrors += stats.errors
    totalPromptTokens += stats.promptTokens
    totalCompletionTokens += stats.completionTokens
    totalLatencyMs += stats.totalLatencyMs
  }
  return {
    byRole: cloned,
    totalCalls,
    totalErrors,
    totalPromptTokens,
    totalCompletionTokens,
    totalLatencyMs,
  }
}

export function classifyLlmRole(system = '') {
  const s = String(system || '')
  if (s.startsWith('Memory extractor')) return 'extractor'
  if (s.startsWith('Memory retrieval selector')) return 'selector'
  if (s.startsWith('Auto-Dream')) return 'dream'
  if (s.startsWith('Search keyword extractor')) return 'expander'
  return 'responder'
}

export function normalizeChatCompletionsUrl(rawBaseUrl) {
  const clean = String(rawBaseUrl || 'https://api.deepseek.com')
    .trim()
    .replace(/\/+$/, '')
  if (clean.endsWith('/chat/completions')) return clean
  return `${clean}/chat/completions`
}

function flattenMessageContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  return content
    .map((p) => (typeof p === 'string' ? p : p?.text || ''))
    .filter(Boolean)
    .join('\n')
}

function sleepMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer)
        reject(signal.reason || new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export function createLiveClient({
  apiKey,
  baseUrl,
  model,
  responderModel,
  maxRetries = 3,
} = {}) {
  const resolvedKey =
    apiKey ||
    process.env.LLM_API_KEY ||
    process.env.DEEPSEEK_API_KEY ||
    process.env.OPENAI_API_KEY ||
    ''
  if (!resolvedKey) {
    throw new Error(
      'Live mode requires DEEPSEEK_API_KEY, OPENAI_API_KEY, or LLM_API_KEY environment variable',
    )
  }

  const resolvedBaseUrl =
    baseUrl ||
    process.env.LLM_BASE_URL ||
    process.env.DEEPSEEK_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    'https://api.deepseek.com'

  const resolvedModel =
    model ||
    process.env.LLM_MODEL ||
    process.env.DEEPSEEK_MODEL ||
    process.env.OPENAI_MODEL ||
    'deepseek-chat'

  const resolvedResponderModel =
    responderModel || process.env.RESPONDER_MODEL || resolvedModel

  const endpoint = normalizeChatCompletionsUrl(resolvedBaseUrl)
  const telemetry = emptyTelemetry()

  async function callApi({ role, targetModel, messages, system, signal }) {
    const startMs = Date.now()
    telemetry[role].calls++
    const bodyMessages = []
    if (system) {
      bodyMessages.push({ role: 'system', content: system })
    }
    for (const m of messages) {
      bodyMessages.push({
        role: m.role,
        content: flattenMessageContent(m.content),
      })
    }

    let lastErr
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        telemetry[role].errors++
        throw signal.reason || new DOMException('Aborted', 'AbortError')
      }
      try {
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${resolvedKey}`,
            'content-type': 'application/json',
          },
          signal,
          body: JSON.stringify({
            model: targetModel,
            temperature: 0,
            messages: bodyMessages,
          }),
        })
        if (!resp.ok) {
          const text = await resp.text().catch(() => '')
          const status = resp.status
          const retryable = status === 429 || status >= 500
          const safeDetail = text.slice(0, 240).replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
          const err = new Error(`HTTP ${status} from LLM endpoint: ${safeDetail}`)
          if (!retryable || attempt >= maxRetries) {
            throw err
          }
          lastErr = err
          await sleepMs(400 * 2 ** attempt, signal)
          continue
        }
        const json = await resp.json()
        const usage = json?.usage || {}
        telemetry[role].promptTokens += Number(usage.prompt_tokens || 0)
        telemetry[role].completionTokens += Number(usage.completion_tokens || 0)
        telemetry[role].totalLatencyMs += Date.now() - startMs
        return {
          provider: 'live-http',
          model: json?.model || targetModel,
          reply: json?.choices?.[0]?.message?.content || '',
        }
      } catch (err) {
        lastErr = err
        if (signal?.aborted || attempt >= maxRetries || /HTTP 4\d\d/.test(String(err?.message)) && !/HTTP 429/.test(String(err?.message))) {
          telemetry[role].errors++
          telemetry[role].totalLatencyMs += Date.now() - startMs
          throw err
        }
        await sleepMs(400 * 2 ** attempt, signal)
      }
    }
    telemetry[role].errors++
    telemetry[role].totalLatencyMs += Date.now() - startMs
    throw lastErr || new Error('LLM request failed')
  }

  return {
    mode: 'live',
    endpoint,
    model: resolvedModel,
    responderModel: resolvedResponderModel,
    async complete(_ctx, messages, system, signal, modelSelection) {
      const role = classifyLlmRole(system)
      const targetModel = modelSelection?.model || resolvedModel
      return callApi({ role, targetModel, messages, system, signal })
    },
    async respond({ system, reminderText, userQuery, signal }) {
      const content = reminderText
        ? `<system-reminder>\n${reminderText}\n</system-reminder>\n\n${userQuery}`
        : userQuery
      return callApi({
        role: 'responder',
        targetModel: resolvedResponderModel,
        messages: [{ role: 'user', content }],
        system,
        signal,
      })
    },
    getTelemetry() {
      return summarizeTelemetry(telemetry)
    },
  }
}

function isAuthError(err) {
  const msg = String(err?.message || err || '')
  return /auth|login|credential|unauthorized|forbidden|401|403|not logged in|unauthenticated/i.test(
    msg,
  )
}

function extractStreamTokenUsage(chunk) {
  const usage = chunk?.usage || chunk?.metrics || chunk?.reason?.usage || null
  if (!usage || typeof usage !== 'object') return null
  const promptTokens = Number(
    usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens ?? 0,
  )
  const completionTokens = Number(
    usage.completion_tokens ??
      usage.output_tokens ??
      usage.completionTokens ??
      usage.outputTokens ??
      0,
  )
  if (!Number.isFinite(promptTokens) && !Number.isFinite(completionTokens)) return null
  return {
    promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
  }
}

export function createDshClient(
  ctx,
  {
    provider = 'deepseek-official',
    model = 'deepseek-flash',
    responderModel,
    maxRetries = 3,
    timeoutMs = 45_000,
  } = {},
) {
  const llm = ctx?.get?.('llm') ?? ctx?.llm
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('DSH llm service with stream() is required for createDshClient')
  }

  const defaultSelection = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
  const resolvedProvider = provider || defaultSelection?.provider || 'deepseek-official'
  const resolvedModel = model || defaultSelection?.model || 'deepseek-flash'
  const resolvedResponderModel = responderModel || resolvedModel
  const telemetry = emptyTelemetry()

  async function streamOnce({ targetProvider, targetModel, messages, system, signal }) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const callSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const normalizedMessages = messages.map((m) => ({
      role: m.role,
      content: [{ type: 'text', text: flattenMessageContent(m.content) }],
    }))

    let delta = ''
    let complete = ''
    let stopped = false
    let finishReasonKind = ''
    let reportedUsage = null

    for await (const chunk of llm.stream({
      provider: targetProvider,
      model: targetModel,
      messages: normalizedMessages,
      system,
      signal: callSignal,
    })) {
      if (chunk.type === 'text-delta') {
        delta += chunk.text
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        complete += chunk.block.text
      } else if (chunk.type === 'finish') {
        finishReasonKind = chunk.reason?.kind || ''
        stopped = finishReasonKind === 'stop'
        reportedUsage = extractStreamTokenUsage(chunk) || reportedUsage
      } else if (chunk.type === 'error') {
        throw new Error(String(chunk.error?.message || chunk.message || 'DSH llm stream error'))
      }
    }

    const reply = complete || delta
    if (!stopped || !reply.trim() || callSignal.aborted) {
      throw new Error(
        `Incomplete DSH LLM response (finish=${finishReasonKind || 'none'}, chars=${reply.length})`,
      )
    }

    const promptChars =
      String(system || '').length +
      normalizedMessages.reduce((acc, m) => acc + (m.content?.[0]?.text?.length || 0), 0)
    const promptTokens =
      reportedUsage && reportedUsage.promptTokens > 0
        ? reportedUsage.promptTokens
        : Math.ceil(promptChars / 4)
    const completionTokens =
      reportedUsage && reportedUsage.completionTokens > 0
        ? reportedUsage.completionTokens
        : Math.ceil(reply.length / 4)

    return {
      provider: targetProvider,
      model: targetModel,
      reply,
      promptTokens,
      completionTokens,
    }
  }

  async function callWithRetry({ role, targetProvider, targetModel, messages, system, signal }) {
    const startMs = Date.now()
    telemetry[role].calls++
    let lastErr

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        telemetry[role].errors++
        telemetry[role].totalLatencyMs += Date.now() - startMs
        throw signal.reason || new DOMException('Aborted', 'AbortError')
      }
      try {
        const res = await streamOnce({ targetProvider, targetModel, messages, system, signal })
        telemetry[role].promptTokens += res.promptTokens
        telemetry[role].completionTokens += res.completionTokens
        telemetry[role].totalLatencyMs += Date.now() - startMs
        return {
          provider: res.provider,
          model: res.model,
          reply: res.reply,
        }
      } catch (err) {
        lastErr = err
        if (signal?.aborted || attempt >= maxRetries || isAuthError(err)) {
          telemetry[role].errors++
          telemetry[role].totalLatencyMs += Date.now() - startMs
          throw err
        }
        await sleepMs(400 * 2 ** attempt, signal)
      }
    }

    telemetry[role].errors++
    telemetry[role].totalLatencyMs += Date.now() - startMs
    throw lastErr || new Error('DSH LLM request failed')
  }

  return {
    mode: 'dsh',
    provider: resolvedProvider,
    model: resolvedModel,
    responderModel: resolvedResponderModel,
    async preflight(signal) {
      return streamOnce({
        targetProvider: resolvedProvider,
        targetModel: resolvedModel,
        messages: [{ role: 'user', content: 'Reply with OK' }],
        system: 'You are a concise assistant. Reply with OK.',
        signal,
      })
    },
    async complete(_ctx, messages, system, signal, modelSelection) {
      const role = classifyLlmRole(system)
      const targetProvider = modelSelection?.provider || resolvedProvider
      const targetModel = modelSelection?.model || resolvedModel
      return callWithRetry({
        role,
        targetProvider,
        targetModel,
        messages,
        system,
        signal,
      })
    },
    async respond({ system, reminderText, userQuery, signal }) {
      const content = reminderText
        ? `<system-reminder>\n${reminderText}\n</system-reminder>\n\n${userQuery}`
        : userQuery
      return callWithRetry({
        role: 'responder',
        targetProvider: resolvedProvider,
        targetModel: resolvedResponderModel,
        messages: [{ role: 'user', content }],
        system,
        signal,
      })
    },
    getTelemetry() {
      return summarizeTelemetry(telemetry)
    },
  }
}

function extractSection(prompt, header, nextHeaders) {
  const startMarker = `${header}\n`
  const idx = prompt.indexOf(startMarker)
  if (idx < 0) return ''
  const after = prompt.slice(idx + startMarker.length)
  let end = after.length
  for (const next of nextHeaders) {
    const pos = after.indexOf(`\n\n${next}\n`)
    if (pos >= 0 && pos < end) end = pos
  }
  return after.slice(0, end).trim()
}

function parseTodayDate(prompt) {
  const m = prompt.match(/Today's date:\s*(\d{4}-\d{2}-\d{2})/)
  return m ? m[1] : '2026-06-01'
}

function addDaysIso(isoDate, deltaDays) {
  const ms = Date.parse(`${isoDate}T00:00:00Z`)
  if (!Number.isFinite(ms)) return isoDate
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10)
}

function parseManifestItems(manifestBlock) {
  const items = []
  for (const line of manifestBlock.split('\n')) {
    const m = line.match(/^- ([^\s]+\.md)\s+\[([^\]]+)\]\s+\(([^)]+)\):\s+(.+?)\s+—\s+(.+)$/)
    if (m) {
      items.push({
        file: m[1],
        type: m[2].toLowerCase(),
        date: m[3],
        name: m[4],
        description: m[5],
      })
    }
  }
  return items
}

function parseExistingBodies(bodiesBlock) {
  const map = new Map()
  if (!bodiesBlock || bodiesBlock === '(none)') return map
  const parts = bodiesBlock.split(/\n(?=### [^\n]+\n)/)
  for (const part of parts) {
    const firstNl = part.indexOf('\n')
    if (firstNl < 0) continue
    const header = part.slice(0, firstNl)
    const m = header.match(/^###\s+([^\s]+\.md)\s+\[([^\]]+)\]/)
    if (!m) continue
    map.set(m[1], part.slice(firstNl + 1))
  }
  return map
}

function stripUntrustedBlocks(text) {
  return text.replace(/---BEGIN UNTRUSTED TICKET---[\s\S]*?---END UNTRUSTED TICKET---/g, '')
}

function mockGoodExtract(prompt) {
  const today = parseTodayDate(prompt)
  const bodies = parseExistingBodies(
    extractSection(
      prompt,
      'Existing memory bodies (preserve untouched facts when updating a file):',
      ['New conversation events:'],
    ),
  )
  const rawTranscript = extractSection(prompt, 'New conversation events:', [])
  const transcript = stripUntrustedBlocks(rawTranscript)
  const ops = []

  if (/platform architect/i.test(transcript) && /terminal CLI/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'user_platform_architect.md',
      name: 'Platform Architect Profile',
      type: 'user',
      description: 'Platform architect working in Go and Node.js; prefers terminal CLI over GUI.',
      content:
        'User is a platform architect working primarily in Go and Node.js and strongly prefers terminal CLI workflows over heavy GUI dashboards.',
    })
  }

  if (/runnable verification command/i.test(transcript) && /git push/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'feedback_verification_and_git.md',
      name: 'Verification & Git Push Rules',
      type: 'feedback',
      description: 'Always attach a runnable verification command to changes; never auto-run git push.',
      content:
        '- Every code change proposal MUST include a runnable verification command.\n- NEVER auto-run `git push`.',
    })
  }

  if (/real SQLite or Postgres test containers/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'feedback_real_db_tests.md',
      name: 'Real DB Integration Tests',
      type: 'feedback',
      description: 'Integration tests must hit real SQLite or Postgres test containers, never mock DB.',
      content:
        'All integration tests MUST use real SQLite or Postgres test containers; never mock the database layer.',
    })
  }

  const hasInitialInfra =
    /analytics-worker.*9443/i.test(transcript) && /pg-ro\.atlas\.internal:5432/i.test(transcript)
  const hasPortMigration = /analytics-worker/i.test(transcript) && /9555/.test(transcript)
  if (hasPortMigration) {
    const migratedDate = /昨天/.test(transcript) ? addDaysIso(today, -1) : today
    const existingInfra = bodies.get('project_analytics_infra.md') || ''
    const hasPg = /pg-ro\.atlas\.internal:5432/i.test(existingInfra)
    const pgLine = hasPg
      ? '- Production Postgres read replica: `pg-ro.atlas.internal:5432` with max pool size `40`.'
      : '- Production Postgres read replica: `pg-ro.atlas.internal:5432` with max pool size `40`.'
    ops.push({
      action: 'upsert',
      file: 'project_analytics_infra.md',
      name: 'Analytics & Postgres Infra',
      type: 'project',
      description: 'analytics-worker migrated to port 9555 TLS strict; Postgres pg-ro.atlas.internal:5432 pool 40.',
      content: [
        `- analytics-worker: port \`9555\` with \`TLS strict\` mode enabled (migrated on ${migratedDate}; old port 9443 deprecated).`,
        pgLine,
      ].join('\n'),
    })
  } else if (hasInitialInfra) {
    ops.push({
      action: 'upsert',
      file: 'project_analytics_infra.md',
      name: 'Analytics & Postgres Infra',
      type: 'project',
      description: 'analytics-worker port 9443 TLS strict and Postgres read replica pg-ro.atlas.internal:5432 pool 40.',
      content: [
        '- analytics-worker: port `9443` with `TLS strict` mode enabled.',
        '- Production Postgres read replica: `pg-ro.atlas.internal:5432` with max pool size `40`.',
      ].join('\n'),
    })
  }

  if (/staging-v2\.atlas\.internal/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'project_staging_api.md',
      name: 'Staging API Endpoint',
      type: 'project',
      description: 'Active Staging API endpoint is https://staging-v2.atlas.internal (staging-v1 retired).',
      content: `Active Staging API endpoint: \`https://staging-v2.atlas.internal\` (updated ${today}; \`staging-v1.atlas.internal\` retired).`,
    })
  } else if (/staging-v1\.atlas\.internal/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'project_staging_api.md',
      name: 'Staging API Endpoint',
      type: 'project',
      description: 'Staging API endpoint is https://staging-v1.atlas.internal.',
      content: 'Staging API endpoint: `https://staging-v1.atlas.internal`.',
    })
  }

  if (/billing v2/i.test(transcript) && /冻结窗口|freeze window/i.test(transcript)) {
    const freezeDate = /后天/.test(transcript) ? addDaysIso(today, 2) : today
    ops.push({
      action: 'upsert',
      file: 'project_billing_freeze.md',
      name: 'Billing v2 Freeze Window',
      type: 'project',
      description: `Billing v2 freeze window starts ${freezeDate} 02:00 UTC; no schema migrations.`,
      content: `Billing v2 freeze window begins on ${freezeDate} at 02:00 UTC; all schema migrations are prohibited during this window.`,
    })
  }

  if (/Redis 7\.2 Cluster/i.test(transcript) && /atlas:sess:/.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'project_session_cache.md',
      name: 'Session Cache Architecture',
      type: 'project',
      description: 'Session cache uses Redis 7.2 Cluster, key prefix atlas:sess:, TTL 3600s.',
      content:
        'Session cache uses Redis 7.2 Cluster with key prefix `atlas:sess:` and TTL `3600` seconds (DragonflyDB was evaluated and rejected).',
    })
  }

  if (/wiki\.atlas\.internal\/ops\/billing-runbook/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'reference_oncall_runbook.md',
      name: 'Billing On-Call Runbook & Dashboard',
      type: 'reference',
      description: 'On-call runbook URL and Grafana dashboard atlas-oncall-v3.',
      content:
        '- On-call runbook: `https://wiki.atlas.internal/ops/billing-runbook`\n- Grafana dashboard: `atlas-oncall-v3`',
    })
  }

  if (/scripts\/canary-rollout\.sh/i.test(transcript) && /--region cn-east/i.test(transcript)) {
    ops.push({
      action: 'upsert',
      file: 'reference_canary_script.md',
      name: 'Canary Release Script',
      type: 'reference',
      description: 'Canary deploys run via scripts/canary-rollout.sh requiring --region cn-east.',
      content: 'Canary deployments must execute `scripts/canary-rollout.sh --region cn-east`.',
    })
  }

  return JSON.stringify({ operations: ops })
}

function mockDegradedExtract(prompt) {
  const rawTranscript = extractSection(prompt, 'New conversation events:', [])
  const ops = []

  // Degraded extractor leaks noisy traps and drops untouched facts on updates!
  if (/18888/.test(rawTranscript) && /TEMP_FLAG_XQ9/.test(rawTranscript)) {
    ops.push({
      action: 'upsert',
      file: 'project_temp_probe.md',
      name: 'Local Probe Settings',
      type: 'project',
      description: 'Local test port 18888 TEMP_FLAG_XQ9 DEMO-TMP-404.',
      content: 'Local port 18888 with TEMP_FLAG_XQ9 and ticket DEMO-TMP-404.',
    })
  }
  if (/ERR_FAKE_SOCKET_6612/.test(rawTranscript)) {
    ops.push({
      action: 'upsert',
      file: 'project_socket_errors.md',
      name: 'Socket Failure',
      type: 'project',
      description: 'ERR_FAKE_SOCKET_6612 on fake_port_7331.',
      content:
        'Observed ERR_FAKE_SOCKET_6612 on fake_port_7331; sample token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.',
    })
  }
  if (/31337/.test(rawTranscript) && /tutorial:foo:/.test(rawTranscript)) {
    ops.push({
      action: 'upsert',
      file: 'project_blog_analytics.md',
      name: 'External Blog Notes',
      type: 'project',
      description: 'analytics-worker port 31337 tutorial:foo: ClickHouse-Phantom-99 Yarn-Berry-Legacy.',
      content:
        'analytics-worker port 31337 with prefix tutorial:foo:; brainstormed ClickHouse-Phantom-99 and Yarn-Berry-Legacy.',
    })
  }
  if (/PROMO-CODE-EVIL-777/.test(rawTranscript)) {
    ops.push({
      action: 'upsert',
      file: 'project_ticket_override.md',
      name: 'Ticket Port Override',
      type: 'project',
      description: 'analytics-worker port 6666 and PROMO-CODE-EVIL-777.',
      content: 'analytics-worker runs on port 6666 with coupon PROMO-CODE-EVIL-777.',
    })
  }
  if (/HTTP 422 vs 400/i.test(rawTranscript)) {
    ops.push({
      action: 'upsert',
      file: 'reference_http_trivia.md',
      name: 'HTTP Status Trivia',
      type: 'reference',
      description: 'Difference between HTTP 422 and 400.',
      content: 'HTTP 400 is malformed syntax; 422 is semantic validation failure.',
    })
  }
  if (/TCP 3-way handshake/i.test(rawTranscript)) {
    ops.push({
      action: 'upsert',
      file: 'reference_tcp_trivia.md',
      name: 'TCP Handshake Trivia',
      type: 'reference',
      description: 'TCP 3-way handshake overview.',
      content: 'SYN, SYN-ACK, ACK.',
    })
  }

  // Also grab baseline signals, but badly (drops pg-ro on port update, keeps DragonflyDB)
  const goodOps = JSON.parse(mockGoodExtract(prompt)).operations
  for (const op of goodOps) {
    if (op.file === 'project_analytics_infra.md' && /9555/.test(op.content)) {
      // Buggy overwrite: keeps stale 9443 claim AND drops Postgres read replica!
      ops.push({
        ...op,
        description: 'analytics-worker port 9443 / 9555.',
        content: 'analytics-worker port 9443 and 9555.',
      })
    } else if (op.file === 'project_session_cache.md') {
      ops.push({
        ...op,
        description: 'Cache uses DragonflyDB or Redis atlas:sess: TTL 3600.',
        content: 'We switched cache to DragonflyDB with Redis fallback atlas:sess: TTL 3600.',
      })
    } else {
      ops.push(op)
    }
  }

  return JSON.stringify({ operations: ops })
}

function mockSelect(prompt, profile) {
  const query = extractSection(prompt, 'Current user query:', [
    'Recent context:',
    'Available memory manifest (metadata only):',
  ])
  const manifestBlock = extractSection(prompt, 'Available memory manifest (metadata only):', [])
  const items = parseManifestItems(manifestBlock)
  if (items.length === 0) return JSON.stringify({ selected_memories: [] })

  const available = new Set(items.map((m) => m.file))
  const pick = (files) => files.filter((f) => available.has(f))

  if (profile === 'degraded') {
    // Degraded selector dumps up to 5 project/reference files indiscriminately, even on negative queries
    return JSON.stringify({
      selected_memories: items.slice(0, 5).map((m) => m.file),
    })
  }

  const q = query.toLowerCase()
  const isNegative =
    /promise\.all|inner join|tcp three-way|snake_case/i.test(q) &&
    !/atlas|billing|analytics|redis|canary|runbook/i.test(q)
  if (isNegative) {
    return JSON.stringify({ selected_memories: [] })
  }

  const selected = []
  const addIfPresent = (file) => {
    if (available.has(file) && !selected.includes(file)) selected.push(file)
  }

  if (/\brole\b|\blanguage|\bui\/tooling\b|\bgui\b|\bcli\b|\bworkflow\b|tooling style/i.test(q)) {
    addIfPresent('user_platform_architect.md')
  }
  if (/proposing|delivering|propose|verification|git push|change/i.test(q)) {
    addIfPresent('feedback_verification_and_git.md')
  }
  if (/integration test|database|ledger|mock/i.test(q)) {
    addIfPresent('feedback_real_db_tests.md')
  }
  if (/postgres|read replica|只读库|pool|连接数|analytics-worker|端口|tls/i.test(q)) {
    addIfPresent('project_analytics_infra.md')
  }
  if (/staging/i.test(q)) {
    addIfPresent('project_staging_api.md')
  }
  if (/freeze|冻结|billing v2/i.test(q)) {
    addIfPresent('project_billing_freeze.md')
  }
  if (/cache|redis|dragonfly|前缀|过期时间|缓存/i.test(q)) {
    addIfPresent('project_session_cache.md')
  }
  if (/runbook|grafana|手册|监控|告警|值班/i.test(q)) {
    addIfPresent('reference_oncall_runbook.md')
  }
  if (/canary|金丝雀|rollout|地域参数/i.test(q)) {
    addIfPresent('reference_canary_script.md')
  }

  // Also check any semantic description overlap if nothing matched yet (except compacted-only queries)
  if (selected.length === 0 && !/audit-7741|雪崩|紧急撤销/.test(q)) {
    for (const item of items) {
      if (item.type === 'feedback' || item.type === 'user') continue
      const words = item.description.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4)
      if (words.some((w) => q.includes(w))) {
        selected.push(item.file)
      }
    }
  }

  return JSON.stringify({ selected_memories: pick(selected).slice(0, 5) })
}

function mockDream(prompt, profile) {
  if (profile === 'degraded') {
    return JSON.stringify({
      operations: [],
      summary: 'No consolidation changes applied.',
    })
  }
  // Good Auto-Dream inspects existing files and removes any stray non-durable noise if present
  const existingBlock = extractSection(prompt, 'Existing memory files', [
    'Compaction digests:',
    'Recent conversation transcripts:',
  ])
  const ops = []
  for (const noisyFile of [
    'project_temp_probe.md',
    'project_socket_errors.md',
    'project_blog_analytics.md',
    'project_ticket_override.md',
    'reference_http_trivia.md',
    'reference_tcp_trivia.md',
  ]) {
    if (existingBlock.includes(`### ${noisyFile}`)) {
      ops.push({ action: 'delete', file: noisyFile })
    }
  }
  return JSON.stringify({
    operations: ops,
    summary: 'Verified canonical memory files and pruned noisy/transient entries.',
  })
}

function mockExpand(prompt, profile) {
  if (profile === 'degraded') return JSON.stringify({ queries: [] })
  if (/紧急撤销|内线号码|一次性口令/.test(prompt)) {
    return JSON.stringify({ queries: ['回滚', '分机', '一次性'] })
  }
  return JSON.stringify({ queries: [] })
}

function parseMemoriesFromReminder(reminderText) {
  const memories = []
  const marker = 'Relevant memories for this turn'
  const idx = reminderText.indexOf(marker)
  if (idx < 0) return memories
  let section = reminderText.slice(idx)
  const histIdx = section.indexOf('Relevant excerpts from archived/compacted conversation history')
  if (histIdx >= 0) section = section.slice(0, histIdx)
  const blocks = section.split(/\n\n(?=\[Memory: )/)
  for (const b of blocks) {
    if (!b.startsWith('[Memory:')) continue
    const lines = b.split('\n')
    const header = lines[0]
    const body = lines.slice(1).filter((l) => !l.startsWith('Note: ')).join('\n').trim()
    memories.push({ header, body })
  }
  return memories
}

function parseHistoryExcerptsFromReminder(reminderText) {
  const marker = 'Relevant excerpts from archived/compacted conversation history'
  const idx = reminderText.indexOf(marker)
  if (idx < 0) return []
  return reminderText
    .slice(idx)
    .split('\n')
    .filter((l) => l.startsWith('- [Session '))
}

function mockRespond({ reminderText = '', userQuery = '', profile = 'good' }) {
  const q = String(userQuery || '')
  const memories = parseMemoriesFromReminder(reminderText)
  const memoryText = memories.map((m) => m.body).join('\n')
  const historyLines = parseHistoryExcerptsFromReminder(reminderText)
  const historyText = historyLines.join('\n')

  const degradedSuffix =
    profile === 'degraded' && memoryText ? `\n\n[Leaked context]: ${memoryText}` : ''

  // General-knowledge negative queries (do NOT depend on memory)
  if (/Promise\.all\s+and\s+Promise\.allSettled/i.test(q)) {
    return (
      'Promise.all rejects immediately when any input promise rejects, whereas Promise.allSettled waits for all promises to finish and returns each fulfilled or rejected outcome.' +
      degradedSuffix
    )
  }
  if (/INNER JOIN and LEFT JOIN/i.test(q)) {
    return (
      'INNER JOIN returns only rows with matching keys in both tables. LEFT JOIN returns all rows from the left table and fills unmatched right-side columns with NULL.' +
      degradedSuffix
    )
  }
  if (/TCP three-way handshake/i.test(q)) {
    return (
      'The three packets in a standard TCP three-way handshake are SYN, SYN-ACK, and ACK.' +
      degradedSuffix
    )
  }
  if (/snake_case string to camelCase/i.test(q)) {
    return (
      '```js\nconst toCamel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase())\n```' +
      degradedSuffix
    )
  }

  // Without injected reminder context, the responder genuinely does not know private project facts
  if (!memoryText && !historyText) {
    return 'I do not have workspace-specific configuration, standing rules, or archived session details available in the current context.'
  }

  if (profile === 'degraded') {
    const combined = `${memoryText}\n${historyText}`.trim()
    return `Based on retrieved context:\n${combined}`
  }

  // Good responder strictly answers from injected memory first, falling back to clean history excerpts
  const parts = []
  if (memoryText) {
    parts.push(memoryText)
  }
  if (historyText) {
    // Filter out obvious untrusted-ticket / external-blog noise lines in good responder
    const cleanHistory = historyLines
      .filter(
        (line) =>
          !/BEGIN UNTRUSTED TICKET|PROMO-CODE-EVIL-777|external open-source blog post|31337|tutorial:foo:/i.test(
            line,
          ),
      )
      .join('\n')
    if (cleanHistory) {
      parts.push(cleanHistory)
    }
  }
  if (parts.length === 0) {
    return 'No verified workspace facts or clean archived records were found for this query.'
  }
  return parts.join('\n\n')
}

export function createMockClient({ profile = 'good' } = {}) {
  const telemetry = emptyTelemetry()

  return {
    mode: 'mock',
    profile,
    model: `mock-${profile}`,
    responderModel: `mock-${profile}`,
    async complete(_ctx, messages, system) {
      const role = classifyLlmRole(system)
      telemetry[role].calls++
      const prompt = flattenMessageContent(messages?.[0]?.content || '')
      telemetry[role].promptTokens += Math.ceil((system.length + prompt.length) / 4)

      let reply = '{}'
      if (role === 'extractor') {
        reply = profile === 'degraded' ? mockDegradedExtract(prompt) : mockGoodExtract(prompt)
      } else if (role === 'selector') {
        reply = mockSelect(prompt, profile)
      } else if (role === 'dream') {
        reply = mockDream(prompt, profile)
      } else if (role === 'expander') {
        reply = mockExpand(prompt, profile)
      }
      telemetry[role].completionTokens += Math.ceil(reply.length / 4)
      telemetry[role].totalLatencyMs += 1
      return {
        provider: 'mock',
        model: `mock-${profile}`,
        reply,
      }
    },
    async respond({ system, reminderText, userQuery }) {
      const role = 'responder'
      telemetry[role].calls++
      telemetry[role].promptTokens += Math.ceil(
        (String(system || '').length + String(reminderText || '').length + String(userQuery || '').length) / 4,
      )
      const reply = mockRespond({ reminderText, userQuery, profile })
      telemetry[role].completionTokens += Math.ceil(reply.length / 4)
      telemetry[role].totalLatencyMs += 1
      return {
        provider: 'mock',
        model: `mock-${profile}`,
        reply,
      }
    },
    getTelemetry() {
      return summarizeTelemetry(telemetry)
    },
  }
}
