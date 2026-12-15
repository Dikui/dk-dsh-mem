/**
 * Core headless service managing Auto-Memory, Auto-Dream consolidation,
 * lossless SQLite history archival, and per-session prompt state for dk-dsh-mem.
 */
import { randomUUID } from 'node:crypto'
import { validateHostAdapter } from './contract.js'
import {
  openHistoryStore,
  extractSearchTerms,
  hasRetrospectiveIntent,
  isIdentifierTerm,
} from './history-store.js'
import {
  completeLlm,
  expandHistoryQueries,
  extractMemories,
  findRelevantMemories,
  formatMemoryContext,
  isTrivialConfirmation,
  runAutoDream,
} from './memory-engine.js'
import {
  DREAM_MIN_COMPACTIONS,
  DREAM_MIN_HOURS,
  DREAM_MIN_SESSIONS,
  DREAM_MIN_TURNS,
  MEMORY_TYPES,
  archiveScopeMemory,
  deleteMemoryFile,
  evaluateDreamGates,
  listDreamBackups,
  readMemoryFile,
  readMemoryIndex,
  readMeta,
  rollbackDreamBackup,
  sanitizeMemoryFile,
  scanMemoryFiles,
  setMemoryPinned,
  writeMemoryFile,
  writeMeta,
} from './memory-store.js'
import {
  ensureScopeMeta,
  isSubagentSession,
  listScopes,
  normalizeScopeId,
  resolveDataDir,
  resolveScopeForSession,
  validateScopeKey,
} from './scope.js'

const INTERNAL_MEMORY_TOOLS = new Set([
  'memory_list',
  'memory_read',
  'memory_write',
  'memory_delete',
  'history_search',
])

const MAX_AUTO_HISTORY_CHARS = 3_000
const MAX_AUTO_HISTORY_EXCERPTS = 4

export function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) parts.push(part)
      continue
    }
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      if (part.text.trim()) parts.push(part.text)
    }
  }
  return parts.join('\n').trim()
}

function boundExcerptText(text, maxChars = 900) {
  const clean = String(text ?? '').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1)}…`
}

function codedError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

async function selectAutomaticHistory({
  historyStore,
  complete,
  ctx,
  scopeKey,
  sessionId,
  query,
  selectedMemories = [],
  modelSelection,
  signal,
  expandTimeoutMs = 8_000,
}) {
  const cleanQuery = String(query ?? '').trim()
  if (!cleanQuery || !historyStore) return []

  const shadowCutoff = await historyStore.getSessionShadowCutoff(sessionId)
  const stats = await historyStore.getScopeStats(scopeKey)
  const retro = hasRetrospectiveIntent(cleanQuery)
  if (shadowCutoff == null && !(stats.sessions > 1 && retro)) {
    return []
  }

  // Curated-Memory Coverage Gate (non-compacted cross-session only):
  // When selected durable memories already cover the queried entities, avoid injecting
  // redundant raw cross-session transcripts that can reintroduce old/distractor text.
  if (shadowCutoff == null && Array.isArray(selectedMemories) && selectedMemories.length > 0) {
    const queryTerms = extractSearchTerms(cleanQuery)
    if (queryTerms.length > 0) {
      const memBlob = selectedMemories
        .map((m) => `${m.name || ''}\n${m.description || ''}\n${m.content || ''}`)
        .join('\n')
        .toLowerCase()
      const identTerms = queryTerms.filter(isIdentifierTerm)
      const asciiTerms = queryTerms.filter((t) => /^[a-zA-Z0-9._:/-]+$/.test(t))
      const nonAsciiTerms = queryTerms.filter((t) => !/^[a-zA-Z0-9._:/-]+$/.test(t))
      const allIdentsCovered = identTerms.every((t) => memBlob.includes(t.toLowerCase()))
      const coveredByMemory =
        allIdentsCovered &&
        (asciiTerms.length > 0
          ? asciiTerms.filter((t) => memBlob.includes(t.toLowerCase())).length /
              asciiTerms.length >=
            0.75
          : nonAsciiTerms.length > 0 &&
            nonAsciiTerms.filter((t) => memBlob.includes(t.toLowerCase())).length /
              nonAsciiTerms.length >=
              0.5)
      if (coveredByMemory) {
        return []
      }
    }
  }

  const excludeCurrentSessionAfterSeq = shadowCutoff != null ? shadowCutoff + 1 : 0
  const seenIds = new Set()
  const collected = []

  const pushHits = (rows) => {
    for (const row of rows ?? []) {
      const dedupKey = row.id != null ? `id:${row.id}` : `${row.sessionId ?? ''}#${row.seq ?? ''}`
      if (seenIds.has(dedupKey)) continue
      seenIds.add(dedupKey)
      collected.push({ ...row, text: boundExcerptText(row.text) })
      if (collected.length >= MAX_AUTO_HISTORY_EXCERPTS) break
    }
  }

  if (shadowCutoff != null) {
    // Stage A1: Search current compacted session first to avoid cross-session distraction
    pushHits(
      await historyStore.searchHistory(scopeKey, {
        query: cleanQuery,
        sessionId,
        beforeSeq: shadowCutoff + 1,
        includeTools: false,
        limit: MAX_AUTO_HISTORY_EXCERPTS,
      }),
    )

    // Stage B: Sidecar query expansion over compacted session when Stage A1 returns 0 hits
    if (collected.length === 0 && retro) {
      const compactions = await historyStore.getCompactionsSince(scopeKey, {
        sessionId,
        limit: 4,
      })
      const compactionSummaries = (compactions ?? []).map((c) => c.summary).filter(Boolean)
      const queries = await expandHistoryQueries({
        complete,
        ctx,
        query: cleanQuery,
        compactionSummaries,
        maxQueries: 6,
        modelSelection,
        signal,
        timeoutMs: expandTimeoutMs,
        scopeKey,
        sessionId,
      })
      if (queries.length > 0) {
        const scoreById = new Map()
        const rowById = new Map()
        for (const expanded of queries) {
          const hits = await historyStore.searchHistory(scopeKey, {
            query: expanded,
            sessionId,
            beforeSeq: shadowCutoff + 1,
            includeTools: false,
            limit: MAX_AUTO_HISTORY_EXCERPTS * 2,
          })
          for (const h of hits ?? []) {
            const key = h.id ?? `${h.sessionId ?? ''}#${h.seq ?? ''}`
            rowById.set(key, h)
            scoreById.set(key, (scoreById.get(key) || 0) + 1)
          }
        }
        if (rowById.size > 0) {
          const ranked = [...rowById.entries()]
            .sort(
              (a, b) =>
                scoreById.get(b[0]) - scoreById.get(a[0]) ||
                Number(b[1].seq ?? b[1].id ?? 0) - Number(a[1].seq ?? a[1].id ?? 0),
            )
            .map((entry) => entry[1])
          pushHits(ranked)
        } else {
          for (const expanded of queries) {
            if (collected.length >= MAX_AUTO_HISTORY_EXCERPTS) break
            const hits = await historyStore.searchHistory(scopeKey, {
              query: expanded,
              excludeSessionId: sessionId,
              excludeCurrentSessionAfterSeq,
              includeTools: false,
              limit: MAX_AUTO_HISTORY_EXCERPTS - collected.length,
            })
            pushHits(hits)
          }
        }
      }
    }

    // Stage A2: Cross-session fallback if compacted session + Stage B yielded 0 hits
    if (collected.length === 0) {
      pushHits(
        await historyStore.searchHistory(scopeKey, {
          query: cleanQuery,
          excludeSessionId: sessionId,
          excludeCurrentSessionAfterSeq,
          includeTools: false,
          limit: MAX_AUTO_HISTORY_EXCERPTS,
        }),
      )
    }
  } else {
    // Cross-session retrospective Stage A lookup
    pushHits(
      await historyStore.searchHistory(scopeKey, {
        query: cleanQuery,
        excludeSessionId: sessionId,
        excludeCurrentSessionAfterSeq: 0,
        includeTools: false,
        limit: MAX_AUTO_HISTORY_EXCERPTS,
      }),
    )
  }

  // Enforce total character budget across historical excerpts
  const bounded = []
  let usedChars = 0
  for (const item of collected) {
    const len = item.text.length + 64
    if (bounded.length > 0 && usedChars + len > MAX_AUTO_HISTORY_CHARS) break
    bounded.push(item)
    usedChars += len
  }
  return bounded
}

export function createMemoryService(ctx, config = {}) {
  const dataDir = resolveDataDir(ctx, config)
  const historyStore = openHistoryStore(dataDir)
  const complete = typeof config?.complete === 'function' ? config.complete : completeLlm
  const now = typeof config?.now === 'function' ? config.now : Date.now
  const extractDebounceMs =
    typeof config?.extractDebounceMs === 'number' && Number.isFinite(config.extractDebounceMs)
      ? Math.max(0, config.extractDebounceMs)
      : 1_500
  const selectorTimeoutMs =
    typeof config?.selectorTimeoutMs === 'number' && Number.isFinite(config.selectorTimeoutMs)
      ? Math.max(10, config.selectorTimeoutMs)
      : 4_000
  const expandTimeoutMs =
    typeof config?.expandTimeoutMs === 'number' && Number.isFinite(config.expandTimeoutMs)
      ? Math.max(10, config.expandTimeoutMs)
      : 4_000
  const autoDreamEnabled = config?.autoDreamEnabled !== false
  const dreamMinHours = config?.dreamMinHours ?? DREAM_MIN_HOURS
  const dreamMinSessions = config?.dreamMinSessions ?? DREAM_MIN_SESSIONS
  const dreamMinTurns = config?.dreamMinTurns ?? DREAM_MIN_TURNS
  const dreamMinCompactions = config?.dreamMinCompactions ?? DREAM_MIN_COMPACTIONS

  const scopeQueues = new Map()
  const sessionStates = new Map()
  const scopeLabels = new Map()
  const capabilities = {
    service: true,
    tools: false,
    commands: false,
    systemPrompt: false,
    httpApi: false,
  }
  let disposed = false

  function enqueueScope(scopeKey, task) {
    const safeKey = normalizeScopeId(scopeKey)
    const prev = scopeQueues.get(safeKey) ?? Promise.resolve()
    const next = prev.then(
      () => task(),
      () => task(),
    )
    const settled = next.then(() => {}, () => {}).finally(() => {
      if (scopeQueues.get(safeKey) === settled) {
        scopeQueues.delete(safeKey)
      }
    })
    scopeQueues.set(safeKey, settled)
    return next
  }

  function rememberScopeInfo(scope) {
    if (!scope?.scopeKey) return
    scopeLabels.set(scope.scopeKey, {
      label: scope.label ?? scope.scopeKey,
      rootPath: scope.rootPath ?? null,
    })
  }

  function resolveScope({ session, scopeId, cwd } = {}) {
    const targetSession = session ?? (cwd ? { header: { cwd } } : undefined)
    const scope = resolveScopeForSession(dataDir, targetSession, scopeId)
    rememberScopeInfo(scope)
    return scope
  }

  function getOrCreateState(sessionId, scope) {
    let state = sessionStates.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        scopeKey: scope.scopeKey,
        label: scope.label,
        rootPath: scope.rootPath,
        lastSurfaceGen: 0,
        indexInjected: false,
        surfacedFiles: new Map(),
        manualWriteTurns: new Set(),
        activeTurn: null,
        debounceTimer: null,
        latestModelSelection: null,
      }
      sessionStates.set(sessionId, state)
    } else {
      state.scopeKey = scope.scopeKey
      state.label = scope.label
      state.rootPath = scope.rootPath
    }
    return state
  }

  function clearDebounceForSession(state) {
    if (state?.debounceTimer) {
      clearTimeout(state.debounceTimer)
      state.debounceTimer = null
    }
  }

  function clearDebouncesForScope(scopeKey) {
    for (const state of sessionStates.values()) {
      if (state.scopeKey === scopeKey) {
        clearDebounceForSession(state)
      }
    }
  }

  function setActiveTurn(sessionId, turn) {
    const state = sessionStates.get(sessionId)
    if (state) state.activeTurn = turn
  }

  function getActiveTurn(sessionId) {
    return sessionStates.get(sessionId)?.activeTurn ?? null
  }

  async function listMemories(scopeKey) {
    const safeKey = normalizeScopeId(scopeKey)
    const nowMs = now()
    return {
      scopeKey: safeKey,
      index: readMemoryIndex(dataDir, safeKey),
      memories: scanMemoryFiles(dataDir, safeKey, { nowMs }),
      meta: readMeta(dataDir, safeKey),
      backups: listDreamBackups(dataDir, safeKey),
    }
  }

  function readMemory(scopeKey, file) {
    const safeKey = normalizeScopeId(scopeKey)
    return readMemoryFile(dataDir, safeKey, file, { nowMs: now() })
  }

  async function writeMemory(scopeKey, input, { sessionId, turn, label, rootPath } = {}) {
    const safeKey = normalizeScopeId(scopeKey)
    const metaInfo = scopeLabels.get(safeKey)
    return enqueueScope(safeKey, async () => {
      const nowMs = now()
      const written = writeMemoryFile(dataDir, safeKey, input, {
        nowMs,
        label: label ?? metaInfo?.label,
        rootPath: rootPath ?? metaInfo?.rootPath,
      })
      if (sessionId) {
        const state = getOrCreateState(sessionId, {
          scopeKey: safeKey,
          label: label ?? metaInfo?.label ?? safeKey,
          rootPath: rootPath ?? metaInfo?.rootPath ?? null,
        })
        state.surfacedFiles.set(written.file, written.modifiedMs)
        if (Number.isFinite(turn)) {
          state.manualWriteTurns.add(turn)
        }
      }
      return written
    })
  }

  async function deleteMemory(scopeKey, file, { archive = true, sessionId, turn } = {}) {
    const safeKey = normalizeScopeId(scopeKey)
    return enqueueScope(safeKey, async () => {
      const deleted = deleteMemoryFile(dataDir, safeKey, file, { nowMs: now(), archive })
      if (sessionId) {
        const state = sessionStates.get(sessionId)
        if (state) {
          try {
            state.surfacedFiles.delete(sanitizeMemoryFile(file))
          } catch {
            // Ignore invalid filenames
          }
          if (Number.isFinite(turn)) {
            state.manualWriteTurns.add(turn)
          }
        }
      }
      return deleted
    })
  }

  async function rollback(scopeKey, backupId = null) {
    const safeKey = normalizeScopeId(scopeKey)
    return enqueueScope(safeKey, async () => {
      const result = rollbackDreamBackup(dataDir, safeKey, backupId, { nowMs: now() })
      for (const state of sessionStates.values()) {
        if (state.scopeKey === safeKey) {
          state.indexInjected = false
          state.surfacedFiles.clear()
        }
      }
      return result
    })
  }

  function runDreamUnsynchronized(scopeKey, { force = false, modelSelection, signal } = {}) {
    clearDebouncesForScope(scopeKey)
    const info = scopeLabels.get(scopeKey)
    return runAutoDream({
      complete,
      ctx,
      historyStore,
      dataDir,
      scopeKey,
      modelSelection,
      signal,
      force,
      now,
      minHours: dreamMinHours,
      minSessions: dreamMinSessions,
      minTurns: dreamMinTurns,
      minCompactions: dreamMinCompactions,
      label: info?.label,
      rootPath: info?.rootPath,
    })
  }

  async function extractNow(scopeKey, sessionId, { modelSelection, signal } = {}) {
    if (disposed) return { ran: false, reason: 'disposed', written: 0, deleted: 0 }
    const safeKey = normalizeScopeId(scopeKey)
    const info = scopeLabels.get(safeKey)
    return enqueueScope(safeKey, () =>
      extractMemories({
        complete,
        ctx,
        historyStore,
        dataDir,
        scopeKey: safeKey,
        sessionId,
        modelSelection: modelSelection ?? sessionStates.get(sessionId)?.latestModelSelection,
        signal,
        now,
        label: info?.label,
        rootPath: info?.rootPath,
      }),
    )
  }

  async function dreamNow(scopeKey, { force = false, modelSelection, signal } = {}) {
    if (disposed) return { ran: false, reason: 'disposed', updated: 0, deleted: 0 }
    const safeKey = normalizeScopeId(scopeKey)
    let fallbackSelection = modelSelection
    if (!fallbackSelection) {
      for (const state of sessionStates.values()) {
        if (state.scopeKey === safeKey && state.latestModelSelection) {
          fallbackSelection = state.latestModelSelection
          break
        }
      }
    }
    return enqueueScope(safeKey, () =>
      runDreamUnsynchronized(safeKey, { force, modelSelection: fallbackSelection, signal }),
    )
  }

  function checkDreamEligibility(scopeKey, { force = false } = {}) {
    const safeKey = normalizeScopeId(scopeKey)
    const nowMs = now()
    const meta = readMeta(dataDir, safeKey)
    const activity = historyStore.getActivitySince(safeKey, meta.lastConsolidatedEventId ?? 0)
    const gate = evaluateDreamGates({
      lastConsolidatedAt: meta.lastConsolidatedAt,
      touchedSessions: activity.touchedSessions,
      touchedTurns: activity.touchedTurns,
      touchedCompactions: activity.touchedCompactions,
      nowMs,
      minHours: dreamMinHours,
      minSessions: dreamMinSessions,
      minTurns: dreamMinTurns,
      minCompactions: dreamMinCompactions,
      force,
    })
    return {
      scopeKey: safeKey,
      ...gate,
      lastConsolidatedAt: meta.lastConsolidatedAt,
      hoursSinceLast:
        meta.lastConsolidatedAt == null
          ? null
          : Number(((nowMs - meta.lastConsolidatedAt) / 3_600_000).toFixed(2)),
      activity,
      thresholds: {
        minHours: dreamMinHours,
        minSessions: dreamMinSessions,
        minTurns: dreamMinTurns,
        minCompactions: dreamMinCompactions,
      },
    }
  }

  async function flushSessionBeforeCompaction(session) {
    if (disposed || !session?.id || isSubagentSession(session)) return null
    const scope = resolveScope({ session })
    const state = getOrCreateState(session.id, scope)
    clearDebounceForSession(state)
    return extractNow(scope.scopeKey, session.id, { modelSelection: state.latestModelSelection })
  }

  function recordSessionEvent(session, event) {
    if (disposed || !session?.id || !event || isSubagentSession(session)) {
      return { recorded: false, reason: 'ignored' }
    }
    const scope = resolveScope({ session })
    const state = getOrCreateState(session.id, scope)
    const createdAt = typeof event.time === 'number' ? event.time : now()

    historyStore.upsertSession({
      id: session.id,
      scopeKey: scope.scopeKey,
      cwd: session.header?.cwd ?? '',
      origin: session.header?.origin ?? '',
      nowMs: createdAt,
    })

    switch (event.type) {
      case 'user/message': {
        if (event.data?.source?.kind !== 'user') {
          return { recorded: false, reason: 'non_user_source' }
        }
        const text = extractTextFromContent(event.data?.content)
        if (!text) return { recorded: false, reason: 'empty' }
        ensureScopeMeta(dataDir, scope)
        const eventId = historyStore.recordEvent({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          kind: 'user',
          role: 'user',
          text,
          createdAt,
        })
        return { recorded: true, eventId, kind: 'user' }
      }

      case 'assistant/message': {
        const text = extractTextFromContent(event.data?.message?.content)
        if (!text) return { recorded: false, reason: 'empty' }
        ensureScopeMeta(dataDir, scope)
        const eventId = historyStore.recordEvent({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          kind: 'assistant',
          role: 'assistant',
          text,
          createdAt,
        })
        return { recorded: true, eventId, kind: 'assistant' }
      }

      case 'tool/result': {
        const msg = event.data?.message
        const toolName = String(msg?.toolName || '')
        if (INTERNAL_MEMORY_TOOLS.has(toolName)) {
          return { recorded: false, reason: 'internal_memory_tool' }
        }
        const text = extractTextFromContent(msg?.content)
        if (!text) return { recorded: false, reason: 'empty' }
        ensureScopeMeta(dataDir, scope)
        const eventId = historyStore.recordEvent({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          kind: 'tool',
          role: 'tool',
          toolName,
          text,
          createdAt,
        })
        return { recorded: true, eventId, kind: 'tool' }
      }

      case 'compaction/start': {
        clearDebounceForSession(state)
        void flushSessionBeforeCompaction(session).catch(() => {})
        return { recorded: false, reason: 'compaction_flush_scheduled' }
      }

      case 'compaction/summary': {
        const summary = typeof event.data?.summary === 'string' ? event.data.summary : ''
        const shadowedStart = event.data?.shadowedRange?.start ?? null
        const shadowedEnd = event.data?.shadowedRange?.end ?? null
        ensureScopeMeta(dataDir, scope)
        const res = historyStore.recordCompaction({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          shadowedStart,
          shadowedEnd,
          summary,
          createdAt,
        })
        if (autoDreamEnabled) {
          void dreamNow(scope.scopeKey, { modelSelection: state.latestModelSelection }).catch(() => {})
        }
        return { recorded: true, ...res, kind: 'compaction' }
      }

      default:
        return { recorded: false, reason: 'untracked_event' }
    }
  }

  async function prepareTurnContext({
    session,
    turn,
    step = 1,
    userText = '',
    modelSelection,
    signal,
  }) {
    if (disposed || !session?.id || isSubagentSession(session) || step !== 1) {
      return null
    }

    const scope = resolveScope({ session })
    const state = getOrCreateState(session.id, scope)
    if (Number.isFinite(turn)) state.activeTurn = turn
    if (modelSelection?.provider && modelSelection?.model) {
      state.latestModelSelection = modelSelection
    }

    const surfaceGen = Number(session?.surface?.replaceGeneration ?? 0)
    if (state.lastSurfaceGen !== surfaceGen) {
      state.lastSurfaceGen = surfaceGen
      state.indexInjected = false
      state.surfacedFiles.clear()
    }

    const nowMs = now()
    const index = readMemoryIndex(dataDir, scope.scopeKey)
    const manifest = scanMemoryFiles(dataDir, scope.scopeKey, { nowMs })
    const includeIndex = !state.indexInjected && Boolean(index.content.trim())

    let selectedMemories = []
    const cleanQuery = String(userText ?? '').trim()
    const trivial = isTrivialConfirmation(cleanQuery)
    const hasUnsurfaced = manifest.some(
      (m) => state.surfacedFiles.get(m.file) !== m.modifiedMs,
    )
    if (manifest.length > 0 && cleanQuery && !trivial && hasUnsurfaced) {
      const selectedFiles = await findRelevantMemories({
        complete,
        ctx,
        manifest,
        query: cleanQuery,
        alreadySurfaced: state.surfacedFiles,
        modelSelection: state.latestModelSelection,
        signal,
        timeoutMs: selectorTimeoutMs,
        scopeKey: scope.scopeKey,
        sessionId: session.id,
      })
      const byFile = new Map(manifest.map((m) => [m.file, m]))
      selectedMemories = selectedFiles.map((f) => byFile.get(f)).filter(Boolean)
    }

    const historicalExcerpts =
      cleanQuery && !trivial
        ? await selectAutomaticHistory({
            historyStore,
            complete,
            ctx,
            scopeKey: scope.scopeKey,
            sessionId: session.id,
            query: cleanQuery,
            selectedMemories,
            modelSelection: state.latestModelSelection,
            signal,
            expandTimeoutMs,
          })
        : []

    const formatted = formatMemoryContext({
      index,
      selectedMemories,
      historicalExcerpts,
      includeIndex,
    })

    if (!formatted.text) return null

    if (formatted.indexIncluded) {
      state.indexInjected = true
    }
    for (const m of selectedMemories) {
      state.surfacedFiles.set(m.file, m.modifiedMs)
    }

    return {
      scopeKey: scope.scopeKey,
      ...formatted,
    }
  }

  function onTurnEnd({ session, turn, modelSelection } = {}) {
    if (disposed || !session?.id || isSubagentSession(session)) {
      return Promise.resolve({ skipped: true, reason: 'ignored' })
    }

    const scope = resolveScope({ session })
    const state = getOrCreateState(session.id, scope)
    if (modelSelection?.provider && modelSelection?.model) {
      state.latestModelSelection = modelSelection
    }
    if (state.activeTurn === turn) {
      state.activeTurn = null
    }
    clearDebounceForSession(state)

    const runPostTurn = async () => {
      if (disposed) return { skipped: true, reason: 'disposed' }
      const manualWrite = Number.isFinite(turn) && state.manualWriteTurns.has(turn)
      if (manualWrite) {
        state.manualWriteTurns.delete(turn)
        await enqueueScope(scope.scopeKey, async () => {
          const latestMeta = readMeta(dataDir, scope.scopeKey)
          const maxId = historyStore.getSessionMaxEventId(scope.scopeKey, session.id)
          if (maxId > (latestMeta.extractedBySession[session.id] ?? 0)) {
            latestMeta.extractedBySession[session.id] = maxId
            writeMeta(dataDir, scope.scopeKey, latestMeta)
          }
          if (autoDreamEnabled) {
            await runDreamUnsynchronized(scope.scopeKey, {
              force: false,
              modelSelection: state.latestModelSelection,
            })
          }
        })
        return { skipped: true, reason: 'manual_tool_write' }
      }

      return enqueueScope(scope.scopeKey, async () => {
        const extraction = await extractMemories({
          complete,
          ctx,
          historyStore,
          dataDir,
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          modelSelection: state.latestModelSelection,
          now,
          label: scope.label,
          rootPath: scope.rootPath,
        })
        let dream = null
        if (autoDreamEnabled) {
          dream = await runDreamUnsynchronized(scope.scopeKey, {
            force: false,
            modelSelection: state.latestModelSelection,
          })
        }
        return { skipped: false, extraction, dream }
      })
    }

    if (extractDebounceMs <= 0 || config?.awaitExtractOnTurnStop === true) {
      return runPostTurn()
    }

    return new Promise((resolvePromise) => {
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null
        void runPostTurn().then(resolvePromise, () => resolvePromise({ skipped: false, error: true }))
      }, extractDebounceMs)
      state.debounceTimer.unref?.()
    })
  }

  function searchHistory(scopeKey, opts = {}) {
    return historyStore.searchHistory(normalizeScopeId(scopeKey), opts)
  }

  function getHistoryAround(scopeKey, sessionId, seq, radius = 3) {
    return historyStore.getEventsAround(normalizeScopeId(scopeKey), sessionId, seq, radius)
  }

  function getScopeStats(scopeKey) {
    return historyStore.getScopeStats(normalizeScopeId(scopeKey))
  }

  function getCompactions(scopeKey, opts = {}) {
    return historyStore.getCompactionsSince(normalizeScopeId(scopeKey), opts)
  }

  function status() {
    return {
      dataDir,
      capabilities: { ...capabilities },
      scopes: listScopes(dataDir),
      autoDreamEnabled,
      thresholds: {
        minHours: dreamMinHours,
        minSessions: dreamMinSessions,
        minTurns: dreamMinTurns,
        minCompactions: dreamMinCompactions,
      },
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const state of sessionStates.values()) {
      clearDebounceForSession(state)
    }
    sessionStates.clear()
    historyStore.close()
  }

  return {
    dataDir,
    historyStore,
    capabilities,
    extractSearchTerms,
    hasRetrospectiveIntent,
    resolveScope,
    listScopes: () => listScopes(dataDir),
    listMemories,
    readMemory,
    writeMemory,
    deleteMemory,
    rollback,
    recordSessionEvent,
    prepareTurnContext,
    onTurnEnd,
    extractNow,
    dreamNow,
    checkDreamEligibility,
    flushSessionBeforeCompaction,
    searchHistory,
    getHistoryAround,
    getScopeStats,
    getCompactions,
    setActiveTurn,
    getActiveTurn,
    status,
    dispose,
  }
}

function presentToolCall(title, rawInput) {
  return {
    card: 'generic',
    title,
    kind: 'other',
    ...(rawInput ? { rawInput } : {}),
  }
}

function jsonTextOutputRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * Create a pluggable `MemoryHostHandle` bound to a validated `MemoryHostAdapter`
 * implementing `dsh-memory-engine/v1`.
 * @param {any} adapter
 */
export function createHost(adapter) {
  validateHostAdapter(adapter)

  const dataDir = adapter.dataDir
  const ownsHistoryStore = !adapter.history
  const historyStore = adapter.history ?? openHistoryStore(dataDir)
  const now = typeof adapter.now === 'function' ? adapter.now : Date.now
  const extractDebounceMs =
    typeof adapter.extractDebounceMs === 'number' && Number.isFinite(adapter.extractDebounceMs)
      ? Math.max(0, adapter.extractDebounceMs)
      : 1_500
  const selectorTimeoutMs =
    typeof adapter.selectorTimeoutMs === 'number' && Number.isFinite(adapter.selectorTimeoutMs)
      ? Math.max(10, adapter.selectorTimeoutMs)
      : 4_000
  const expandTimeoutMs =
    typeof adapter.expandTimeoutMs === 'number' && Number.isFinite(adapter.expandTimeoutMs)
      ? Math.max(10, adapter.expandTimeoutMs)
      : 4_000
  const autoDreamEnabled = adapter.autoDreamEnabled !== false
  const dreamMinHours = adapter.dreamMinHours ?? DREAM_MIN_HOURS
  const dreamMinSessions = adapter.dreamMinSessions ?? DREAM_MIN_SESSIONS
  const dreamMinTurns = adapter.dreamMinTurns ?? DREAM_MIN_TURNS
  const dreamMinCompactions = adapter.dreamMinCompactions ?? DREAM_MIN_COMPACTIONS
  const guards = adapter.guards ?? {}

  const completeAdapter = (_ctx, messages, system, signal, modelSelection, meta = {}) =>
    adapter.complete({
      scopeKey: meta.scopeKey,
      sessionId: meta.sessionId,
      purpose: meta.purpose ?? 'other',
      system,
      messages,
      modelSelection,
      signal,
    })

  const scopeQueues = new Map()
  const sessionStates = new Map()
  let disposed = false

  function normalizeScope(scope) {
    if (typeof scope === 'string') {
      const scopeKey = validateScopeKey(scope)
      return {
        scopeKey,
        label: scopeKey,
        kind: 'workspace',
        storageDir: undefined,
        readonly: false,
      }
    }
    if (!scope || typeof scope !== 'object' || typeof scope.scopeKey !== 'string') {
      throw codedError('INVALID_SCOPE_KEY', 'Scope descriptor requires a string scopeKey')
    }
    const scopeKey = validateScopeKey(scope.scopeKey)
    return {
      scopeKey,
      label: typeof scope.label === 'string' && scope.label.trim() ? scope.label.trim() : scopeKey,
      kind: typeof scope.kind === 'string' ? scope.kind : 'workspace',
      storageDir: typeof scope.storageDir === 'string' && scope.storageDir.trim() ? scope.storageDir : undefined,
      readonly: scope.readonly === true,
    }
  }

  function enqueueScope(scopeKey, task) {
    const safeKey = validateScopeKey(scopeKey)
    const prev = scopeQueues.get(safeKey) ?? Promise.resolve()
    const next = prev.then(
      () => task(),
      () => task(),
    )
    const settled = next.then(() => {}, () => {}).finally(() => {
      if (scopeQueues.get(safeKey) === settled) {
        scopeQueues.delete(safeKey)
      }
    })
    scopeQueues.set(safeKey, settled)
    return next
  }

  function getOrCreateSessionState(sessionId) {
    let state = sessionStates.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        lastEpoch: 0,
        invalidated: false,
        indexInjected: false,
        surfacedFiles: new Map(),
        manualWriteTurns: new Set(),
        activeTurn: null,
        debounceTimer: null,
        latestModelSelection: null,
        readScopeKeys: new Set(),
        writeScopeKey: null,
      }
      sessionStates.set(sessionId, state)
    }
    return state
  }

  function clearDebounceForSession(state) {
    if (state?.debounceTimer) {
      clearTimeout(state.debounceTimer)
      state.debounceTimer = null
    }
  }

  function clearDebouncesForScope(scopeKey) {
    for (const state of sessionStates.values()) {
      if (state.writeScopeKey === scopeKey || state.readScopeKeys.has(scopeKey)) {
        clearDebounceForSession(state)
      }
    }
  }

  function notifyChanged(payload) {
    if (typeof guards.onMemoryChanged !== 'function') return
    try {
      void Promise.resolve(guards.onMemoryChanged(payload)).catch(() => {})
    } catch {
      // Never allow observer errors to break memory mutations
    }
  }

  function assertWritable(desc) {
    if (desc.readonly) {
      throw codedError('READONLY_SCOPE', `Memory scope "${desc.scopeKey}" is read-only`)
    }
  }

  function setActiveTurn(sessionId, turn) {
    if (!sessionId) return
    const state = getOrCreateSessionState(sessionId)
    state.activeTurn = turn
  }

  function getActiveTurn(sessionId) {
    return sessionStates.get(sessionId)?.activeTurn ?? null
  }

  function invalidateSession(sessionId) {
    if (!sessionId) return
    const state = sessionStates.get(sessionId)
    if (!state) return
    state.invalidated = true
    state.indexInjected = false
    state.surfacedFiles.clear()
  }

  function invalidateSessionsForScope(scopeKey) {
    for (const state of sessionStates.values()) {
      if (state.readScopeKeys.has(scopeKey) || state.writeScopeKey === scopeKey) {
        state.invalidated = true
        state.indexInjected = false
        state.surfacedFiles.clear()
      }
    }
  }

  async function onSessionEvent(session, event) {
    if (disposed || !ownsHistoryStore || !session?.id || !event || isSubagentSession(session)) {
      return { recorded: false, reason: 'ignored' }
    }
    const resolved = await adapter.resolveContext({ sessionId: session.id, session })
    if (!resolved?.writeScope) {
      return { recorded: false, reason: 'ignored' }
    }
    const scope = normalizeScope(resolved.writeScope)
    const createdAt = typeof event.time === 'number' ? event.time : now()
    historyStore.upsertSession({
      id: session.id,
      scopeKey: scope.scopeKey,
      cwd: session.header?.cwd ?? '',
      origin: session.header?.origin ?? '',
      nowMs: createdAt,
    })

    switch (event.type) {
      case 'user/message': {
        if (event.data?.source?.kind !== 'user') {
          return { recorded: false, reason: 'non_user_source' }
        }
        const text = extractTextFromContent(event.data?.content)
        if (!text) return { recorded: false, reason: 'empty' }
        if (!scope.storageDir) ensureScopeMeta(dataDir, scope)
        const eventId = historyStore.recordEvent({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          kind: 'user',
          role: 'user',
          text,
          createdAt,
        })
        return { recorded: true, eventId, kind: 'user' }
      }
      case 'assistant/message': {
        const text = extractTextFromContent(event.data?.message?.content)
        if (!text) return { recorded: false, reason: 'empty' }
        if (!scope.storageDir) ensureScopeMeta(dataDir, scope)
        const eventId = historyStore.recordEvent({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          kind: 'assistant',
          role: 'assistant',
          text,
          createdAt,
        })
        return { recorded: true, eventId, kind: 'assistant' }
      }
      case 'tool/result': {
        const msg = event.data?.message
        const toolName = String(msg?.toolName || '')
        if (INTERNAL_MEMORY_TOOLS.has(toolName)) {
          return { recorded: false, reason: 'internal_memory_tool' }
        }
        const text = extractTextFromContent(msg?.content)
        if (!text) return { recorded: false, reason: 'empty' }
        if (!scope.storageDir) ensureScopeMeta(dataDir, scope)
        const eventId = historyStore.recordEvent({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          kind: 'tool',
          role: 'tool',
          toolName,
          text,
          createdAt,
        })
        return { recorded: true, eventId, kind: 'tool' }
      }
      case 'compaction/summary': {
        const summary = typeof event.data?.summary === 'string' ? event.data.summary : ''
        const res = historyStore.recordCompaction({
          scopeKey: scope.scopeKey,
          sessionId: session.id,
          seq: event.seq,
          shadowedStart: event.data?.shadowedRange?.start ?? null,
          shadowedEnd: event.data?.shadowedRange?.end ?? null,
          summary,
          createdAt,
        })
        return { recorded: true, ...res, kind: 'compaction' }
      }
      default:
        return { recorded: false, reason: 'untracked_event' }
    }
  }

  async function prepareTurn({
    sessionId,
    session,
    turn,
    epoch = 0,
    userText = '',
    modelSelection,
    signal,
  } = {}) {
    if (disposed || !sessionId || isSubagentSession(session)) return null
    const resolved = await adapter.resolveContext({ sessionId, session })
    if (!resolved) return null

    const writeScope = resolved.writeScope ? normalizeScope(resolved.writeScope) : null
    const rawReadScopes =
      Array.isArray(resolved.readScopes) && resolved.readScopes.length > 0
        ? resolved.readScopes
        : writeScope
          ? [writeScope]
          : []
    const readScopes = rawReadScopes.map(normalizeScope)
    const state = getOrCreateSessionState(sessionId)
    state.writeScopeKey = writeScope?.scopeKey ?? null
    state.readScopeKeys = new Set(readScopes.map((s) => s.scopeKey))

    if (Number.isFinite(turn)) state.activeTurn = turn
    if (modelSelection?.provider && modelSelection?.model) {
      state.latestModelSelection = modelSelection
    }
    if (state.lastEpoch !== epoch || state.invalidated) {
      state.lastEpoch = epoch
      state.invalidated = false
      state.indexInjected = false
      state.surfacedFiles.clear()
    }

    const nowMs = now()
    const multiScope = readScopes.length > 1
    const indexBlocks = []
    const manifest = []
    const bySelectionId = new Map()

    for (const s of readScopes) {
      const idx = readMemoryIndex(dataDir, s.scopeKey, { storageDir: s.storageDir })
      const trimmedIdx = idx.content.trim()
      if (trimmedIdx) {
        indexBlocks.push(multiScope ? `### ${s.label}\n${trimmedIdx}` : trimmedIdx)
      }
      const files = scanMemoryFiles(dataDir, s.scopeKey, { nowMs, storageDir: s.storageDir })
      for (const m of files) {
        const selectionId = multiScope ? `${s.scopeKey}::${m.file}` : m.file
        const entry = {
          ...m,
          selectionId,
          scopeKey: s.scopeKey,
          ...(multiScope ? { scopeLabel: s.label } : {}),
        }
        manifest.push(entry)
        bySelectionId.set(selectionId, entry)
      }
    }

    const combinedIndexContent = indexBlocks.join('\n\n')
    const includeIndex = !state.indexInjected && Boolean(combinedIndexContent)
    const allowAutoRecall = resolved.allowAutoRecall !== false
    const cleanQuery = String(userText ?? '').trim()
    const trivial = isTrivialConfirmation(cleanQuery)

    let selectedMemories = []
    const hasUnsurfaced = manifest.some(
      (m) => state.surfacedFiles.get(m.selectionId) !== m.modifiedMs,
    )
    if (allowAutoRecall && manifest.length > 0 && cleanQuery && !trivial && hasUnsurfaced) {
      const selectedIds = await findRelevantMemories({
        complete: completeAdapter,
        manifest,
        query: cleanQuery,
        alreadySurfaced: state.surfacedFiles,
        modelSelection: state.latestModelSelection,
        signal,
        timeoutMs: selectorTimeoutMs,
        scopeKey: writeScope?.scopeKey ?? readScopes[0]?.scopeKey,
        sessionId,
      })
      selectedMemories = selectedIds.map((id) => bySelectionId.get(id)).filter(Boolean)
    }

    const primaryScopeKey = writeScope?.scopeKey ?? readScopes[0]?.scopeKey
    const historicalExcerpts =
      allowAutoRecall && primaryScopeKey && cleanQuery && !trivial
        ? await selectAutomaticHistory({
            historyStore,
            complete: completeAdapter,
            scopeKey: primaryScopeKey,
            sessionId,
            query: cleanQuery,
            selectedMemories,
            modelSelection: state.latestModelSelection,
            signal,
            expandTimeoutMs,
          })
        : []

    const formatted = formatMemoryContext({
      index: { content: combinedIndexContent },
      selectedMemories,
      historicalExcerpts,
      includeIndex,
    })

    if (formatted.indexIncluded) {
      state.indexInjected = true
    }
    for (const m of selectedMemories) {
      state.surfacedFiles.set(m.selectionId, m.modifiedMs)
    }

    return {
      writeScope,
      readScopes,
      residentIndex: formatted.residentIndexText,
      recalledMemories: selectedMemories,
      recalledText: formatted.recalledText,
      historicalExcerpts,
      historyText: formatted.historyText,
      renderedText: formatted.text,
      indexIncluded: formatted.indexIncluded,
      selectedFiles: formatted.selectedFiles,
      historyCount: formatted.historyCount,
    }
  }

  function runDreamUnsynchronized(scopeDesc, { force = false, modelSelection, signal } = {}) {
    clearDebouncesForScope(scopeDesc.scopeKey)
    return runAutoDream({
      complete: completeAdapter,
      historyStore,
      dataDir,
      scopeKey: scopeDesc.scopeKey,
      modelSelection,
      signal,
      force,
      now,
      minHours: dreamMinHours,
      minSessions: dreamMinSessions,
      minTurns: dreamMinTurns,
      minCompactions: dreamMinCompactions,
      label: scopeDesc.label,
      storageDir: scopeDesc.storageDir,
      extraSecretCheck: guards.containsSecret,
      isRecentlyDeleted: guards.isRecentlyDeleted,
      trustedOnly: true,
    })
  }

  async function extract(scope, sessionId, { modelSelection, signal } = {}) {
    if (disposed) return { ran: false, reason: 'disposed', written: 0, deleted: 0 }
    const s = normalizeScope(scope)
    if (s.readonly) return { ran: false, reason: 'readonly', written: 0, deleted: 0 }
    return enqueueScope(s.scopeKey, async () => {
      const res = await extractMemories({
        complete: completeAdapter,
        historyStore,
        dataDir,
        scopeKey: s.scopeKey,
        sessionId,
        modelSelection: modelSelection ?? sessionStates.get(sessionId)?.latestModelSelection,
        signal,
        now,
        label: s.label,
        storageDir: s.storageDir,
        extraSecretCheck: guards.containsSecret,
        isRecentlyDeleted: guards.isRecentlyDeleted,
        trustedOnly: true,
      })
      if (res.ran && (res.written > 0 || res.deleted > 0)) {
        notifyChanged({ scopeKey: s.scopeKey, source: 'extract', written: res.written, deleted: res.deleted })
      }
      return res
    })
  }

  async function dream(scope, { force = false, modelSelection, signal } = {}) {
    if (disposed) return { ran: false, reason: 'disposed', updated: 0, deleted: 0 }
    const s = normalizeScope(scope)
    if (s.readonly) return { ran: false, reason: 'readonly', updated: 0, deleted: 0 }
    let fallbackSelection = modelSelection
    if (!fallbackSelection) {
      for (const state of sessionStates.values()) {
        if ((state.writeScopeKey === s.scopeKey || state.readScopeKeys.has(s.scopeKey)) && state.latestModelSelection) {
          fallbackSelection = state.latestModelSelection
          break
        }
      }
    }
    return enqueueScope(s.scopeKey, async () => {
      const res = await runDreamUnsynchronized(s, { force, modelSelection: fallbackSelection, signal })
      if (res.ran && (res.updated > 0 || res.deleted > 0)) {
        notifyChanged({ scopeKey: s.scopeKey, source: 'dream', written: res.updated, deleted: res.deleted })
      }
      return res
    })
  }

  async function checkDream(scope, { force = false } = {}) {
    const s = normalizeScope(scope)
    const nowMs = now()
    const meta = readMeta(dataDir, s.scopeKey, { storageDir: s.storageDir })
    const activity = await historyStore.getActivitySince(s.scopeKey, meta.lastConsolidatedEventId ?? 0)
    const gate = evaluateDreamGates({
      lastConsolidatedAt: meta.lastConsolidatedAt,
      touchedSessions: activity.touchedSessions,
      touchedTurns: activity.touchedTurns,
      touchedCompactions: activity.touchedCompactions,
      nowMs,
      minHours: dreamMinHours,
      minSessions: dreamMinSessions,
      minTurns: dreamMinTurns,
      minCompactions: dreamMinCompactions,
      force,
    })
    return {
      scopeKey: s.scopeKey,
      ...gate,
      lastConsolidatedAt: meta.lastConsolidatedAt,
      hoursSinceLast:
        meta.lastConsolidatedAt == null
          ? null
          : Number(((nowMs - meta.lastConsolidatedAt) / 3_600_000).toFixed(2)),
      activity,
      thresholds: {
        minHours: dreamMinHours,
        minSessions: dreamMinSessions,
        minTurns: dreamMinTurns,
        minCompactions: dreamMinCompactions,
      },
    }
  }

  async function onTurnEnd({ sessionId, session, turn, manualWriteInTurn = false, modelSelection } = {}) {
    if (disposed || !sessionId || isSubagentSession(session)) {
      return { skipped: true, reason: 'ignored' }
    }
    const resolved = await adapter.resolveContext({ sessionId, session })
    if (!resolved?.writeScope || resolved.writeScope.readonly === true || resolved.allowExtract === false) {
      return { skipped: true, reason: 'readonly_or_disabled' }
    }
    const writeScope = normalizeScope(resolved.writeScope)
    const state = getOrCreateSessionState(sessionId)
    state.writeScopeKey = writeScope.scopeKey
    if (modelSelection?.provider && modelSelection?.model) {
      state.latestModelSelection = modelSelection
    }
    if (state.activeTurn === turn) {
      state.activeTurn = null
    }
    clearDebounceForSession(state)

    const runPostTurn = async () => {
      if (disposed) return { skipped: true, reason: 'disposed' }
      const manualWrite = manualWriteInTurn || (Number.isFinite(turn) && state.manualWriteTurns.has(turn))
      if (manualWrite) {
        if (Number.isFinite(turn)) state.manualWriteTurns.delete(turn)
        await enqueueScope(writeScope.scopeKey, async () => {
          const latestMeta = readMeta(dataDir, writeScope.scopeKey, { storageDir: writeScope.storageDir })
          const maxId = await historyStore.getSessionMaxEventId(writeScope.scopeKey, sessionId)
          if (maxId > (latestMeta.extractedBySession[sessionId] ?? 0)) {
            latestMeta.extractedBySession[sessionId] = maxId
            writeMeta(dataDir, writeScope.scopeKey, latestMeta, { storageDir: writeScope.storageDir })
          }
          if (autoDreamEnabled) {
            const d = await runDreamUnsynchronized(writeScope, {
              force: false,
              modelSelection: state.latestModelSelection,
            })
            if (d.ran && (d.updated > 0 || d.deleted > 0)) {
              notifyChanged({ scopeKey: writeScope.scopeKey, source: 'dream', written: d.updated, deleted: d.deleted })
            }
          }
        })
        return { skipped: true, reason: 'manual_tool_write' }
      }

      return enqueueScope(writeScope.scopeKey, async () => {
        const extraction = await extractMemories({
          complete: completeAdapter,
          historyStore,
          dataDir,
          scopeKey: writeScope.scopeKey,
          sessionId,
          modelSelection: state.latestModelSelection,
          now,
          label: writeScope.label,
          storageDir: writeScope.storageDir,
          extraSecretCheck: guards.containsSecret,
          isRecentlyDeleted: guards.isRecentlyDeleted,
          trustedOnly: true,
        })
        if (extraction.ran && (extraction.written > 0 || extraction.deleted > 0)) {
          notifyChanged({
            scopeKey: writeScope.scopeKey,
            source: 'extract',
            written: extraction.written,
            deleted: extraction.deleted,
          })
        }
        let dreamRes = null
        if (autoDreamEnabled) {
          dreamRes = await runDreamUnsynchronized(writeScope, {
            force: false,
            modelSelection: state.latestModelSelection,
          })
          if (dreamRes.ran && (dreamRes.updated > 0 || dreamRes.deleted > 0)) {
            notifyChanged({
              scopeKey: writeScope.scopeKey,
              source: 'dream',
              written: dreamRes.updated,
              deleted: dreamRes.deleted,
            })
          }
        }
        return { skipped: false, extraction, dream: dreamRes }
      })
    }

    if (extractDebounceMs <= 0) {
      return runPostTurn()
    }

    return new Promise((resolvePromise) => {
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null
        void runPostTurn().then(resolvePromise, () => resolvePromise({ skipped: false, error: true }))
      }, extractDebounceMs)
      state.debounceTimer.unref?.()
    })
  }

  async function flushBeforeCompaction({
    sessionId,
    session,
    reason = 'compaction',
    timeoutMs = 8_000,
    modelSelection,
    signal,
  } = {}) {
    if (disposed || !sessionId || isSubagentSession(session)) {
      return { ran: false, reason: 'ignored', written: 0, deleted: 0 }
    }
    const state = sessionStates.get(sessionId)
    clearDebounceForSession(state)

    const resolved = await adapter.resolveContext({ sessionId, session })
    if (!resolved?.writeScope || resolved.writeScope.readonly === true || resolved.allowExtract === false) {
      return { ran: false, reason: 'readonly_or_disabled', written: 0, deleted: 0 }
    }
    const writeScope = normalizeScope(resolved.writeScope)
    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8_000
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error(`flushBeforeCompaction timeout (${reason})`)), effectiveTimeoutMs)
    timer.unref?.()
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal

    try {
      const work = enqueueScope(writeScope.scopeKey, async () => {
        if (combinedSignal.aborted) {
          return { ran: false, reason: 'timeout', written: 0, deleted: 0 }
        }
        const res = await extractMemories({
          complete: completeAdapter,
          historyStore,
          dataDir,
          scopeKey: writeScope.scopeKey,
          sessionId,
          modelSelection: modelSelection ?? state?.latestModelSelection,
          signal: combinedSignal,
          timeoutMs: effectiveTimeoutMs,
          now,
          label: writeScope.label,
          storageDir: writeScope.storageDir,
          extraSecretCheck: guards.containsSecret,
          isRecentlyDeleted: guards.isRecentlyDeleted,
          trustedOnly: true,
        })
        if (res.ran && (res.written > 0 || res.deleted > 0)) {
          notifyChanged({
            scopeKey: writeScope.scopeKey,
            source: `flush:${reason}`,
            written: res.written,
            deleted: res.deleted,
          })
        }
        return res
      })

      const timeoutRace = new Promise((resolveTimeout) => {
        const onAbort = () => resolveTimeout({ ran: false, reason: 'timeout', written: 0, deleted: 0 })
        if (combinedSignal.aborted) {
          onAbort()
          return
        }
        combinedSignal.addEventListener('abort', onAbort, { once: true })
      })

      return await Promise.race([work, timeoutRace])
    } catch {
      return { ran: false, reason: 'error', written: 0, deleted: 0 }
    } finally {
      clearTimeout(timer)
    }
  }

  async function list(scope) {
    const s = normalizeScope(scope)
    const nowMs = now()
    return {
      scopeKey: s.scopeKey,
      label: s.label,
      readonly: s.readonly,
      index: readMemoryIndex(dataDir, s.scopeKey, { storageDir: s.storageDir }),
      memories: scanMemoryFiles(dataDir, s.scopeKey, { nowMs, storageDir: s.storageDir }),
      meta: readMeta(dataDir, s.scopeKey, { storageDir: s.storageDir }),
      backups: listDreamBackups(dataDir, s.scopeKey, { storageDir: s.storageDir }),
    }
  }

  function read(scope, file) {
    const s = normalizeScope(scope)
    return readMemoryFile(dataDir, s.scopeKey, file, { nowMs: now(), storageDir: s.storageDir })
  }

  async function write(scope, input, opts = {}) {
    const s = normalizeScope(scope)
    assertWritable(s)
    return enqueueScope(s.scopeKey, async () => {
      const nowMs = now()
      const written = writeMemoryFile(dataDir, s.scopeKey, input, {
        nowMs,
        label: opts.label ?? s.label,
        storageDir: s.storageDir,
        extraSecretCheck: guards.containsSecret,
      })
      if (opts.sessionId) {
        const state = getOrCreateSessionState(opts.sessionId)
        const key = state.readScopeKeys.size > 1 ? `${s.scopeKey}::${written.file}` : written.file
        state.surfacedFiles.set(key, written.modifiedMs)
        if (Number.isFinite(opts.turn)) {
          state.manualWriteTurns.add(opts.turn)
        }
      }
      notifyChanged({ scopeKey: s.scopeKey, source: opts.source ?? 'manual', file: written.file, op: 'write' })
      return written
    })
  }

  async function remove(scope, file, opts = {}) {
    const s = normalizeScope(scope)
    assertWritable(s)
    return enqueueScope(s.scopeKey, async () => {
      const deleted = deleteMemoryFile(dataDir, s.scopeKey, file, {
        nowMs: now(),
        archive: opts.archive !== false,
        storageDir: s.storageDir,
      })
      if (opts.sessionId) {
        const state = sessionStates.get(opts.sessionId)
        if (state) {
          try {
            const safe = sanitizeMemoryFile(file)
            state.surfacedFiles.delete(safe)
            state.surfacedFiles.delete(`${s.scopeKey}::${safe}`)
          } catch {
            // Ignore invalid filenames
          }
          if (Number.isFinite(opts.turn)) {
            state.manualWriteTurns.add(opts.turn)
          }
        }
      }
      if (deleted) {
        notifyChanged({ scopeKey: s.scopeKey, source: opts.source ?? 'manual', file, op: 'delete' })
      }
      return deleted
    })
  }

  async function setPinned(scope, file, pinned, opts = {}) {
    const s = normalizeScope(scope)
    assertWritable(s)
    return enqueueScope(s.scopeKey, async () => {
      const updated = setMemoryPinned(dataDir, s.scopeKey, file, pinned, {
        nowMs: now(),
        storageDir: s.storageDir,
      })
      if (updated) {
        notifyChanged({
          scopeKey: s.scopeKey,
          source: opts.source ?? 'pin',
          file: updated.file,
          op: pinned ? 'pin' : 'unpin',
        })
      }
      return updated
    })
  }

  function listBackups(scope) {
    const s = normalizeScope(scope)
    return listDreamBackups(dataDir, s.scopeKey, { storageDir: s.storageDir })
  }

  async function rollback(scope, backupId = null) {
    const s = normalizeScope(scope)
    assertWritable(s)
    return enqueueScope(s.scopeKey, async () => {
      const result = rollbackDreamBackup(dataDir, s.scopeKey, backupId, {
        nowMs: now(),
        storageDir: s.storageDir,
      })
      invalidateSessionsForScope(s.scopeKey)
      notifyChanged({ scopeKey: s.scopeKey, source: 'rollback', backupId: result.backupId, op: 'rollback' })
      return result
    })
  }

  async function archiveScope(scope, targetDir = null) {
    const s = normalizeScope(scope)
    clearDebouncesForScope(s.scopeKey)
    invalidateSessionsForScope(s.scopeKey)
    return enqueueScope(s.scopeKey, () =>
      archiveScopeMemory(dataDir, s.scopeKey, targetDir, {
        storageDir: s.storageDir,
        nowMs: now(),
      }),
    )
  }

  function getPromptGuidance({
    toolNames = ['memory_list', 'memory_read', 'memory_write', 'memory_delete'],
    historyToolName = 'read_own_chat',
  } = {}) {
    const toolList = Array.isArray(toolNames) && toolNames.length > 0 ? toolNames.join(', ') : 'memory_list, memory_read, memory_write, memory_delete'
    return [
      '## Persistent Auto-Memory & Lossless History',
      'Automatic long-term memory is active across turns, checkpoints, and conversation segments:',
      '- Background extraction and Auto-Dream consolidation automatically maintain `MEMORY.md` and typed topic files (`user`, `feedback`, `project`, `reference`).',
      `- When the user explicitly asks to remember, update, pin, or forget a durable fact or preference, use ${toolList} directly with descriptive <type>_<topic>.md filenames (preserving untouched facts when updating an existing file). Never store secrets, tokens, or passwords, and never alter pinned entries unless the user explicitly asks.`,
      '- Injected memories are point-in-time observations rather than live truth; verify claims marked stale against current files or state before acting.',
      historyToolName
        ? `- Earlier turns and compacted/archived segments remain searchable in history. Call \`${historyToolName}\` whenever earlier identifiers, design decisions, or archived conversation details are needed.`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  }

  function getToolDefinitions({ resolveScopeForTool, includeHistorySearch = false } = {}) {
    const defaultResolve = async (args, exec, action) => {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
      const resolved = await adapter.resolveContext({
        sessionId,
        session: exec?.agent?.session,
        scopeId: args?.scope ?? args?.scope_id,
      })
      if (!resolved) {
        return { error: 'No memory scope is available in this context.' }
      }
      if (action === 'list' && Array.isArray(resolved.readScopes) && resolved.readScopes.length > 0) {
        return { scopes: resolved.readScopes.map(normalizeScope) }
      }
      if (action === 'read' && Array.isArray(resolved.readScopes) && resolved.readScopes.length > 0) {
        return { scopes: resolved.readScopes.map(normalizeScope), scope: normalizeScope(resolved.readScopes[0]) }
      }
      if (!resolved.writeScope) {
        return { error: 'Memory is read-only or unavailable for writing in this context.' }
      }
      return { scope: normalizeScope(resolved.writeScope) }
    }

    const resolveTarget = resolveScopeForTool ?? defaultResolve
    const currentTurnOf = (exec) => {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
      if (!sessionId) return undefined
      const t = getActiveTurn(sessionId)
      return t == null ? undefined : t
    }

    const defs = [
      {
        name: 'memory_list',
        description:
          'List the Auto-Memory index (MEMORY.md) and metadata of durable memory topic files for the active scope (or named scope).',
        host: 'independent',
        isConcurrencySafe: () => true,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: {
              type: 'string',
              enum: [...MEMORY_TYPES],
              description: 'Optional filter by Claude Code memory type.',
            },
            scope: {
              type: 'string',
              description: 'Optional scope selector (e.g. own, group, team, or entity name).',
            },
            scope_id: {
              type: 'string',
              description: 'Optional explicit scope identifier override.',
            },
          },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              scopeKey: { type: 'string' },
              indexLines: { type: 'integer' },
              indexBytes: { type: 'integer' },
              indexTruncated: { type: 'boolean' },
              memories: { type: 'array' },
            },
            required: ['scopeKey', 'indexLines', 'indexBytes', 'indexTruncated', 'memories'],
          },
          render: jsonTextOutputRender,
        },
        presentCall: (args) => presentToolCall('List Auto-Memory', args?.type || args?.scope || args?.scope_id),
        async execute(args, exec) {
          const res = await resolveTarget(args, exec, 'list')
          if (res?.error) throw codedError('MEMORY_SCOPE_ERROR', res.error)
          const targetScopes = Array.isArray(res?.scopes)
            ? res.scopes.map(normalizeScope)
            : [normalizeScope(res.scope)]
          const primary = targetScopes[0]
          const primaryListed = await list(primary)
          const allMemories = []
          for (const sc of targetScopes) {
            const listed = sc.scopeKey === primary.scopeKey ? primaryListed : await list(sc)
            const filtered = args?.type
              ? listed.memories.filter((m) => m.type === args.type)
              : listed.memories
            for (const m of filtered) {
              allMemories.push({
                scopeKey: sc.scopeKey,
                scopeLabel: sc.label,
                readonly: sc.readonly,
                file: m.file,
                name: m.name,
                type: m.type,
                description: m.description,
                modified: m.modified,
                pinned: Boolean(m.pinned),
                ageDays: m.ageDays,
                stale: m.stale,
              })
            }
          }
          return {
            scopeKey: primaryListed.scopeKey,
            indexLines: primaryListed.index.lines,
            indexBytes: primaryListed.index.bytes,
            indexTruncated: primaryListed.index.truncated,
            memories: allMemories,
          }
        },
      },
      {
        name: 'memory_read',
        description: 'Read the full frontmatter, freshness status, and body of one Auto-Memory topic file.',
        host: 'independent',
        isConcurrencySafe: () => true,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: {
              type: 'string',
              description: 'Memory filename to read (e.g. project_architecture.md).',
            },
            scope: {
              type: 'string',
              description: 'Optional scope selector (e.g. own, group, team, or entity name).',
            },
            scope_id: {
              type: 'string',
              description: 'Optional explicit scope identifier override.',
            },
          },
          required: ['file'],
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              found: { type: 'boolean' },
              scopeKey: { type: 'string' },
              file: { type: 'string' },
              name: { type: 'string' },
              type: { type: 'string' },
              description: { type: 'string' },
              modified: { type: 'string' },
              pinned: { type: 'boolean' },
              stale: { type: 'boolean' },
              staleWarning: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['found', 'scopeKey', 'file'],
          },
          render: jsonTextOutputRender,
        },
        presentCall: (args) => presentToolCall('Read Memory', args?.file),
        async execute(args, exec) {
          const res = await resolveTarget(args, exec, 'read')
          if (res?.error) throw codedError('MEMORY_SCOPE_ERROR', res.error)
          const candidates = Array.isArray(res?.scopes)
            ? res.scopes.map(normalizeScope)
            : [normalizeScope(res.scope)]
          const safeFile = sanitizeMemoryFile(args.file)
          for (const sc of candidates) {
            const item = read(sc, safeFile)
            if (item) {
              return {
                found: true,
                scopeKey: sc.scopeKey,
                file: item.file,
                name: item.name,
                type: item.type,
                description: item.description,
                modified: item.modified,
                pinned: Boolean(item.pinned),
                stale: item.stale,
                staleWarning: item.staleWarning,
                content: item.content,
              }
            }
          }
          return {
            found: false,
            scopeKey: candidates[0].scopeKey,
            file: safeFile,
          }
        },
      },
      {
        name: 'memory_write',
        description:
          'Create or update a durable Claude Code Auto-Memory file and rebuild MEMORY.md. Use descriptive <type>_<topic>.md filenames and preserve untouched facts when updating existing files.',
        host: 'independent',
        isConcurrencySafe: () => false,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: {
              type: 'string',
              description: 'Optional target filename such as feedback_code_style.md. Omit for automatic descriptive naming.',
            },
            name: {
              type: 'string',
              description: 'Short human-readable memory title.',
            },
            type: {
              type: 'string',
              enum: [...MEMORY_TYPES],
              description: 'Claude Code memory type: user, feedback, project, or reference.',
            },
            description: {
              type: 'string',
              description: 'Concise 1-line summary used in MEMORY.md for relevance selection.',
            },
            content: {
              type: 'string',
              description: 'Full Markdown memory body (must never include secrets or tokens).',
            },
            pinned: {
              type: 'boolean',
              description: 'True only when the user asks to pin this rule permanently against automatic modification or deletion.',
            },
            scope: {
              type: 'string',
              description: 'Optional target scope selector (e.g. own, group, team, or entity name).',
            },
            scope_id: {
              type: 'string',
              description: 'Optional explicit scope identifier override.',
            },
          },
          required: ['name', 'type', 'description', 'content'],
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              saved: { type: 'boolean' },
              scopeKey: { type: 'string' },
              file: { type: 'string' },
              type: { type: 'string' },
              name: { type: 'string' },
              modified: { type: 'string' },
              pinned: { type: 'boolean' },
            },
            required: ['saved', 'scopeKey', 'file', 'type', 'name'],
          },
          render: jsonTextOutputRender,
        },
        presentCall: (args) => presentToolCall('Save Memory', args?.file || args?.name),
        async execute(args, exec) {
          const res = await resolveTarget(args, exec, 'write')
          if (res?.error) throw codedError('MEMORY_SCOPE_ERROR', res.error)
          const sc = normalizeScope(res.scope)
          const written = await write(
            sc,
            {
              file: args.file,
              name: args.name,
              type: args.type,
              description: args.description,
              content: args.content,
              ...(args.pinned !== undefined ? { pinned: args.pinned === true } : {}),
            },
            {
              sessionId: exec?.agent?.session?.id ?? exec?.agent?.id,
              turn: currentTurnOf(exec),
              source: 'tool',
            },
          )
          return {
            saved: true,
            scopeKey: sc.scopeKey,
            file: written.file,
            type: written.type,
            name: written.name,
            modified: written.modified,
            pinned: Boolean(written.pinned),
          }
        },
      },
      {
        name: 'memory_delete',
        description: 'Delete a stale or contradicted Auto-Memory topic file (soft-archived into .archive/).',
        host: 'independent',
        isConcurrencySafe: () => false,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: {
              type: 'string',
              description: 'Memory filename to delete.',
            },
            scope: {
              type: 'string',
              description: 'Optional target scope selector.',
            },
            scope_id: {
              type: 'string',
              description: 'Optional explicit scope identifier override.',
            },
          },
          required: ['file'],
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              deleted: { type: 'boolean' },
              scopeKey: { type: 'string' },
              file: { type: 'string' },
            },
            required: ['deleted', 'scopeKey', 'file'],
          },
          render: jsonTextOutputRender,
        },
        presentCall: (args) => presentToolCall('Delete Memory', args?.file),
        async execute(args, exec) {
          const res = await resolveTarget(args, exec, 'delete')
          if (res?.error) throw codedError('MEMORY_SCOPE_ERROR', res.error)
          const sc = normalizeScope(res.scope)
          const safeFile = sanitizeMemoryFile(args.file)
          const deleted = await remove(sc, safeFile, {
            archive: true,
            sessionId: exec?.agent?.session?.id ?? exec?.agent?.id,
            turn: currentTurnOf(exec),
            source: 'tool',
          })
          return {
            deleted,
            scopeKey: sc.scopeKey,
            file: safeFile,
          }
        },
      },
    ]

    if (includeHistorySearch) {
      defs.push({
        name: 'history_search',
        description:
          'Search archived conversation history and compaction summaries, or inspect events around a specific seq.',
        host: 'independent',
        isConcurrencySafe: () => true,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'Exact identifier, phrase, or CJK/English keywords.' },
            session_id: { type: 'string', description: 'Optional session ID filter.' },
            around_seq: { type: 'integer', description: 'Optional event sequence number to inspect neighboring context.' },
            radius: { type: 'integer', description: 'Number of events before/after around_seq (default 3).' },
            include_tools: { type: 'boolean', description: 'Include archived tool outputs in keyword search.' },
            limit: { type: 'integer', description: 'Maximum hits to return (default 6).' },
            scope: { type: 'string', description: 'Optional scope selector.' },
            scope_id: { type: 'string', description: 'Optional explicit scope identifier override.' },
          },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              scopeKey: { type: 'string' },
              mode: { type: 'string' },
              count: { type: 'integer' },
              results: { type: 'array' },
            },
            required: ['scopeKey', 'mode', 'count', 'results'],
          },
          render: jsonTextOutputRender,
        },
        presentCall: (args) =>
          presentToolCall(
            'Search Lossless History',
            args?.around_seq != null ? `${args.session_id || ''}#${args.around_seq}` : args?.query,
          ),
        async execute(args, exec) {
          const res = await resolveTarget(args, exec, 'history')
          if (res?.error) throw codedError('MEMORY_SCOPE_ERROR', res.error)
          const sc = normalizeScope(res.scope ?? res.scopes?.[0])
          if (args?.around_seq != null) {
            const targetSession = String(args.session_id || exec?.agent?.session?.id || '').trim()
            if (!targetSession) return { scopeKey: sc.scopeKey, mode: 'around', count: 0, results: [] }
            const radius = Math.max(0, Math.min(20, Number(args.radius ?? 3) || 3))
            const rows = await historyStore.getEventsAround(sc.scopeKey, targetSession, Number(args.around_seq), radius)
            return { scopeKey: sc.scopeKey, mode: 'around', count: rows.length, results: rows }
          }
          const query = String(args?.query ?? '').trim()
          if (!query) return { scopeKey: sc.scopeKey, mode: 'search', count: 0, results: [] }
          const limit = Math.max(1, Math.min(20, Number(args?.limit ?? 6) || 6))
          const rows = await historyStore.searchHistory(sc.scopeKey, {
            query,
            sessionId: args?.session_id || null,
            includeTools: args?.include_tools === true,
            limit,
          })
          return { scopeKey: sc.scopeKey, mode: 'search', count: rows.length, results: rows }
        },
      })
    }

    return defs
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const state of sessionStates.values()) {
      clearDebounceForSession(state)
    }
    sessionStates.clear()
    if (ownsHistoryStore) {
      historyStore.close()
    }
  }

  return {
    dataDir,
    ownsHistoryStore,
    onSessionEvent,
    prepareTurn,
    onTurnEnd,
    flushBeforeCompaction,
    invalidateSession,
    setActiveTurn,
    getActiveTurn,
    list,
    read,
    write,
    delete: remove,
    setPinned,
    extract,
    dream,
    checkDream,
    listBackups,
    rollback,
    archiveScope,
    getPromptGuidance,
    getToolDefinitions,
    dispose,
  }
}
