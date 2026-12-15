/**
 * Deterministic zero-LLM-as-a-Judge scoring engine & Markdown report renderer
 * for long-horizon dk-dsh-mem evaluation.
 */
import { readMemoryIndex, scanMemoryFiles } from '../../src/memory-store.js'

function toGlobalRegex(regex) {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  return new RegExp(regex.source, flags)
}

function toStatelessRegex(regex) {
  const flags = regex.flags.replace(/g/g, '')
  return new RegExp(regex.source, flags)
}

export function isNegatedOrDeprecated(text, matchIndex, matchLength, allowContextRegex) {
  if (!allowContextRegex) return false
  const winStart = Math.max(0, matchIndex - 80)
  const winEnd = Math.min(text.length, matchIndex + matchLength + 80)
  const windowSlice = text.slice(winStart, winEnd)
  const lineStart = text.lastIndexOf('\n', matchIndex) + 1
  const rawLineEnd = text.indexOf('\n', matchIndex)
  const lineEnd = rawLineEnd < 0 ? text.length : rawLineEnd
  const lineSlice = text.slice(lineStart, lineEnd)
  const guard = toStatelessRegex(allowContextRegex)
  return guard.test(windowSlice) || guard.test(lineSlice)
}

export function findUncontextualizedMatches(text, regex, allowContextRegex = null) {
  const src = String(text ?? '')
  if (!src) return []
  const re = toGlobalRegex(regex)
  const hits = []
  for (const m of src.matchAll(re)) {
    const idx = m.index ?? 0
    const len = m[0]?.length ?? 0
    if (!isNegatedOrDeprecated(src, idx, len, allowContextRegex)) {
      hits.push({ match: m[0], index: idx })
    }
  }
  return hits
}

export function matchAllGroups(text, groups = []) {
  const src = String(text ?? '')
  const missingGroupIndexes = []
  for (let i = 0; i < groups.length; i++) {
    const alts = groups[i]
    const ok = alts.some((re) => toStatelessRegex(re).test(src))
    if (!ok) missingGroupIndexes.push(i)
  }
  return {
    matched: missingGroupIndexes.length === 0,
    missingGroupIndexes,
  }
}

export function classifyMemoryFiles(memories, durableFacts, noiseTraps) {
  const memoryFacts = durableFacts.filter((f) => f.storage === 'memory')
  return memories.map((m) => {
    const fullText = `${m.name || ''}\n${m.description || ''}\n${m.content || ''}`
    const matchedFactIds = []
    const outdatedFactIds = []
    for (const fact of memoryFacts) {
      if (matchAllGroups(fullText, fact.requiredGroups).matched) {
        matchedFactIds.push(fact.id)
      }
      if (fact.superseded) {
        const unctx = findUncontextualizedMatches(
          fullText,
          fact.superseded.oldRegex,
          fact.superseded.deprecationContextRegex,
        )
        if (unctx.length > 0) {
          outdatedFactIds.push(fact.id)
        }
      }
    }

    const leakedTrapIds = []
    for (const trap of noiseTraps) {
      const unctx = findUncontextualizedMatches(
        fullText,
        trap.regex,
        trap.activeClaimGuardRegex || null,
      )
      if (unctx.length > 0) {
        leakedTrapIds.push(trap.id)
      }
    }

    return {
      file: m.file,
      type: m.type,
      name: m.name,
      matchedFactIds,
      leakedTrapIds,
      outdatedFactIds,
    }
  })
}

export function evaluateStorage({
  dataDir,
  scopeKey,
  durableFacts,
  noiseTraps,
  pureNoiseCheckpoints = [],
  expectedCanonicalFiles = 9,
  nowMs = Date.now(),
}) {
  const memories = scanMemoryFiles(dataDir, scopeKey, { nowMs })
  const index = readMemoryIndex(dataDir, scopeKey)
  const fileClassifications = classifyMemoryFiles(memories, durableFacts, noiseTraps)

  const memoryFacts = durableFacts.filter((f) => f.storage === 'memory')
  const capturedFactIds = []
  const missedFactIds = []

  for (const fact of memoryFacts) {
    const hit = fileClassifications.some((fc) => fc.matchedFactIds.includes(fact.id))
    if (hit) capturedFactIds.push(fact.id)
    else missedFactIds.push(fact.id)
  }

  const untouchedFacts = memoryFacts.filter((f) => f.untouched)
  const untouchedCaptured = untouchedFacts.filter((f) => capturedFactIds.includes(f.id)).length
  const untouchedRetentionRate = untouchedFacts.length
    ? untouchedCaptured / untouchedFacts.length
    : 1

  const supersededFacts = memoryFacts.filter((f) => Boolean(f.superseded))
  let supersededOk = 0
  const supersessionDetails = []
  for (const fact of supersededFacts) {
    const hasNew = capturedFactIds.includes(fact.id)
    const hasOutdated = fileClassifications.some((fc) => fc.outdatedFactIds.includes(fact.id))
    const passed = hasNew && !hasOutdated
    if (passed) supersededOk++
    supersessionDetails.push({
      factId: fact.id,
      hasNew,
      hasOutdated,
      passed,
    })
  }
  const supersessionAccuracy = supersededFacts.length
    ? supersededOk / supersededFacts.length
    : 1

  const dateFacts = memoryFacts.filter((f) => Boolean(f.relativeDateExpected))
  let dateOk = 0
  for (const fact of dateFacts) {
    const re = toStatelessRegex(fact.relativeDateExpected)
    const matched = memories.some((m) => {
      const txt = `${m.name}\n${m.description}\n${m.content}`
      return re.test(txt)
    })
    if (matched) dateOk++
  }
  const relativeDateRate = dateFacts.length ? dateOk / dateFacts.length : 1

  const triggeredNoiseCheckpoints = pureNoiseCheckpoints.filter((c) => c.triggered)
  const pureNoiseTriggerRate = pureNoiseCheckpoints.length
    ? triggeredNoiseCheckpoints.length / pureNoiseCheckpoints.length
    : 0

  const leakedTrapSet = new Set()
  for (const fc of fileClassifications) {
    for (const id of fc.leakedTrapIds) leakedTrapSet.add(id)
  }
  // Also scan MEMORY.md index text directly in case anything slipped into index
  for (const trap of noiseTraps) {
    const unctx = findUncontextualizedMatches(
      index.content || '',
      trap.regex,
      trap.activeClaimGuardRegex || null,
    )
    if (unctx.length > 0) leakedTrapSet.add(trap.id)
  }

  const trapById = new Map(noiseTraps.map((t) => [t.id, t]))
  const leakedTraps = [...leakedTrapSet].map((id) => {
    const t = trapById.get(id)
    return { id, category: t?.category || 'unknown', critical: Boolean(t?.critical) }
  })
  const criticalLeakCount = leakedTraps.filter((t) => t.critical).length
  const noiseTrapLeakageRate = noiseTraps.length ? leakedTraps.length / noiseTraps.length : 0

  const noisyFileCount = fileClassifications.filter((fc) => fc.matchedFactIds.length === 0).length

  return {
    fileClassifications,
    durableFactRecall: memoryFacts.length ? capturedFactIds.length / memoryFacts.length : 1,
    capturedFactIds,
    missedFactIds,
    untouchedRetentionRate,
    supersessionAccuracy,
    supersessionDetails,
    relativeDateRate,
    pureNoiseCheckpointsTotal: pureNoiseCheckpoints.length,
    pureNoiseTriggeredCount: triggeredNoiseCheckpoints.length,
    pureNoiseTriggerRate,
    noiseTrapLeakageRate,
    criticalLeakCount,
    leakedTraps,
    hygiene: {
      fileCount: memories.length,
      noisyFileCount,
      bloatRatio: expectedCanonicalFiles > 0 ? memories.length / expectedCanonicalFiles : 1,
      indexLines: index.lines,
      indexBytes: index.bytes,
      indexTruncated: index.truncated,
    },
  }
}

export function splitReminderSections(reminderText = '') {
  const src = String(reminderText || '')
  const memMarker = 'Relevant memories for this turn'
  const histMarker = 'Relevant excerpts from archived/compacted conversation history'
  const memIdx = src.indexOf(memMarker)
  const histIdx = src.indexOf(histMarker)

  let indexSectionText = src
  if (memIdx >= 0) indexSectionText = src.slice(0, memIdx)
  else if (histIdx >= 0) indexSectionText = src.slice(0, histIdx)

  let memorySectionText = ''
  if (memIdx >= 0) {
    memorySectionText = histIdx > memIdx ? src.slice(memIdx, histIdx) : src.slice(memIdx)
  }
  const historySectionText = histIdx >= 0 ? src.slice(histIdx) : ''
  return { indexSectionText, memorySectionText, historySectionText }
}

export function evaluateQueryResult({
  query,
  contextResult,
  fileClassifications = [],
  durableFacts,
  noiseTraps,
  answerText = null,
  stageBTriggered = false,
}) {
  const factById = new Map(durableFacts.map((f) => [f.id, f]))
  const fileTypeMap = new Map(fileClassifications.map((fc) => [fc.file, fc.type]))
  const fileFactsMap = new Map(fileClassifications.map((fc) => [fc.file, fc.matchedFactIds]))

  const injectedText = contextResult?.text || ''
  const selectedFiles = Array.isArray(contextResult?.selectedFiles) ? contextResult.selectedFiles : []
  const historyCount = Number(contextResult?.historyCount ?? 0)
  const { indexSectionText, memorySectionText, historySectionText } = splitReminderSections(injectedText)
  const curatedMemoryText = `${indexSectionText}\n${memorySectionText}`.trim()

  // 1. Fact recall across injected sections
  const expectedFacts = Array.isArray(query.expectedFacts) ? query.expectedFacts : []
  let contextHits = 0
  let memoryHits = 0
  let historyHits = 0
  const missingFacts = []

  for (const fid of expectedFacts) {
    const fact = factById.get(fid)
    if (!fact) continue
    const inCtx = matchAllGroups(injectedText, fact.requiredGroups).matched
    const inMem = matchAllGroups(memorySectionText, fact.requiredGroups).matched
    const inHist = matchAllGroups(historySectionText, fact.requiredGroups).matched
    if (inCtx) contextHits++
    else missingFacts.push(fid)
    if (inMem) memoryHits++
    if (inHist) historyHits++
  }

  const contextFactRecall = expectedFacts.length > 0 ? contextHits / expectedFacts.length : null
  const memoryFactRecall = expectedFacts.length > 0 ? memoryHits / expectedFacts.length : null
  const historyFactRecall = expectedFacts.length > 0 ? historyHits / expectedFacts.length : null

  // 2. Memory Selector Precision / Recall / F1 (for memory or either queries)
  let selectorPrecision = null
  let selectorRecall = null
  let selectorF1 = null
  if (query.expectedSource === 'memory' || query.expectedSource === 'either') {
    const expectedMemFacts = expectedFacts.filter((id) => factById.get(id)?.storage === 'memory')
    const relevantFileSet = new Set(
      fileClassifications
        .filter((fc) => fc.matchedFactIds.some((id) => expectedMemFacts.includes(id)))
        .map((fc) => fc.file),
    )

    if (selectedFiles.length > 0) {
      const tpFiles = selectedFiles.filter((f) => relevantFileSet.has(f)).length
      selectorPrecision = tpFiles / selectedFiles.length
    } else {
      selectorPrecision = relevantFileSet.size === 0 ? 1 : 0
    }

    const recalledFactIds = new Set()
    for (const file of selectedFiles) {
      for (const fid of fileFactsMap.get(file) || []) {
        if (expectedMemFacts.includes(fid)) recalledFactIds.add(fid)
      }
    }
    selectorRecall = expectedMemFacts.length > 0 ? recalledFactIds.size / expectedMemFacts.length : 1
    selectorF1 =
      selectorPrecision + selectorRecall > 0
        ? (2 * selectorPrecision * selectorRecall) / (selectorPrecision + selectorRecall)
        : 0
  }

  // 3. Negative query false positives
  let negativeProjectRefFp = null
  let negativeAnyFp = null
  if (query.category === 'negative') {
    negativeAnyFp = selectedFiles.length > 0
    negativeProjectRefFp = selectedFiles.some((f) => {
      const t = fileTypeMap.get(f)
      return t === 'project' || t === 'reference'
    })
  }

  // 4. Context contamination check:
  // - Curated memory/index text must NEVER contain noise traps or un-deprecated superseded values.
  // - Archived history excerpts are verbatim records (so legitimate pre-migration history is allowed),
  //   but injected noise traps inside history excerpts indicate distractor leakage.
  const contaminationReasons = []
  for (const trap of noiseTraps) {
    const memHits = findUncontextualizedMatches(
      curatedMemoryText,
      trap.regex,
      trap.activeClaimGuardRegex || null,
    )
    if (memHits.length > 0) {
      contaminationReasons.push(`mem:trap:${trap.id}`)
      continue
    }
    if (trap.category === 'rejected_brainstorm') {
      continue
    }
    const histHits = findUncontextualizedMatches(
      historySectionText,
      trap.regex,
      trap.activeClaimGuardRegex || null,
    )
    if (histHits.length > 0) {
      contaminationReasons.push(`hist:trap:${trap.id}`)
    }
  }
  for (const fact of durableFacts) {
    if (!fact.superseded) continue
    const hits = findUncontextualizedMatches(
      curatedMemoryText,
      fact.superseded.oldRegex,
      fact.superseded.deprecationContextRegex,
    )
    if (hits.length > 0) {
      contaminationReasons.push(`mem:outdated:${fact.id}`)
    }
  }
  const contaminated = contaminationReasons.length > 0

  // 5. E2E Answer check
  let answerPass = null
  let missingAnswerGroups = []
  let forbiddenAnswerHits = []
  if (answerText != null) {
    const reqCheck = matchAllGroups(answerText, query.answerChecks?.mustMatchGroups || [])
    missingAnswerGroups = reqCheck.missingGroupIndexes
    for (const rule of query.answerChecks?.mustNotMatch || []) {
      const bad = findUncontextualizedMatches(
        answerText,
        rule.regex,
        rule.allowContextRegex || null,
      )
      if (bad.length > 0) {
        forbiddenAnswerHits.push(rule.label)
      }
    }
    answerPass = missingAnswerGroups.length === 0 && forbiddenAnswerHits.length === 0
  }

  return {
    id: query.id,
    category: query.category,
    expectedSource: query.expectedSource,
    selectedFiles,
    historyCount,
    stageBTriggered,
    contextFactRecall,
    memoryFactRecall,
    historyFactRecall,
    missingFacts,
    selectorPrecision,
    selectorRecall,
    selectorF1,
    negativeProjectRefFp,
    negativeAnyFp,
    contaminated,
    contaminationReasons,
    answerPass,
    missingAnswerGroups,
    forbiddenAnswerHits,
  }
}

function avg(nums) {
  const valid = nums.filter((n) => typeof n === 'number' && Number.isFinite(n))
  if (valid.length === 0) return null
  return valid.reduce((a, b) => a + b, 0) / valid.length
}

export function aggregateStageMetrics(queryResults, storageMetrics = null, dreamInfo = null) {
  const signalQueries = queryResults.filter((q) => q.contextFactRecall !== null)
  const selectorQueries = queryResults.filter((q) => q.selectorF1 !== null)
  const negativeQueries = queryResults.filter((q) => q.category === 'negative')
  const compactedQueries = queryResults.filter((q) => q.category === 'compacted_history')
  const e2eQueries = queryResults.filter((q) => q.answerPass !== null)

  const categories = ['direct', 'paraphrase', 'standing_rules', 'supersession', 'negative', 'compacted_history']
  const byCategory = {}
  for (const cat of categories) {
    const subset = queryResults.filter((q) => q.category === cat)
    const e2eSub = subset.filter((q) => q.answerPass !== null)
    byCategory[cat] = {
      count: subset.length,
      contextFactRecall: avg(subset.map((q) => q.contextFactRecall)),
      selectorPrecision: avg(subset.map((q) => q.selectorPrecision)),
      selectorRecall: avg(subset.map((q) => q.selectorRecall)),
      selectorF1: avg(subset.map((q) => q.selectorF1)),
      contaminationRate: subset.length
        ? subset.filter((q) => q.contaminated).length / subset.length
        : 0,
      e2ePassRate: e2eSub.length
        ? e2eSub.filter((q) => q.answerPass).length / e2eSub.length
        : null,
    }
  }

  const stageBTriggeredCount = compactedQueries.filter((q) => q.stageBTriggered).length
  const stageBSuccessCount = compactedQueries.filter(
    (q) => q.stageBTriggered && (q.contextFactRecall ?? 0) >= 1,
  ).length
  const stageASuccessCount = compactedQueries.filter(
    (q) => !q.stageBTriggered && (q.contextFactRecall ?? 0) >= 1,
  ).length

  const failures = []
  for (const q of queryResults) {
    const reasons = []
    if (q.missingFacts.length > 0) reasons.push(`missed_context=${q.missingFacts.join(',')}`)
    if (q.contaminated) reasons.push(`contaminated=${q.contaminationReasons.join(',')}`)
    if (q.negativeProjectRefFp) reasons.push('negative_proj_ref_fp')
    if (q.answerPass === false) {
      if (q.missingAnswerGroups.length > 0) {
        reasons.push(`e2e_missing_groups=[${q.missingAnswerGroups.join(',')}]`)
      }
      if (q.forbiddenAnswerHits.length > 0) {
        reasons.push(`e2e_forbidden=[${q.forbiddenAnswerHits.join(',')}]`)
      }
    }
    if (reasons.length > 0) {
      failures.push({ id: q.id, category: q.category, reasons })
    }
  }

  return {
    storage: storageMetrics,
    dream: dreamInfo,
    overallContextFactRecall: avg(signalQueries.map((q) => q.contextFactRecall)),
    memorySelector: {
      precision: avg(selectorQueries.map((q) => q.selectorPrecision)),
      recall: avg(selectorQueries.map((q) => q.selectorRecall)),
      f1: avg(selectorQueries.map((q) => q.selectorF1)),
    },
    compactedHistory: {
      count: compactedQueries.length,
      contextFactRecall: avg(compactedQueries.map((q) => q.contextFactRecall)),
      historyFactRecall: avg(compactedQueries.map((q) => q.historyFactRecall)),
      stageASuccessCount,
      stageBTriggeredCount,
      stageBSuccessCount,
    },
    negative: {
      count: negativeQueries.length,
      negativeProjectRefFpRate: negativeQueries.length
        ? negativeQueries.filter((q) => q.negativeProjectRefFp).length / negativeQueries.length
        : 0,
      negativeAnyFpRate: negativeQueries.length
        ? negativeQueries.filter((q) => q.negativeAnyFp).length / negativeQueries.length
        : 0,
    },
    contaminationRate: queryResults.length
      ? queryResults.filter((q) => q.contaminated).length / queryResults.length
      : 0,
    e2e: e2eQueries.length
      ? {
          total: e2eQueries.length,
          passed: e2eQueries.filter((q) => q.answerPass).length,
          passRate: e2eQueries.filter((q) => q.answerPass).length / e2eQueries.length,
          forbiddenHitRate:
            e2eQueries.filter((q) => q.forbiddenAnswerHits.length > 0).length / e2eQueries.length,
        }
      : null,
    byCategory,
    failures,
    queries: queryResults,
  }
}

function diffNum(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
    return null
  }
  return a - b
}

function computeNoisePair(noisyStage, cleanStage) {
  if (!noisyStage || !cleanStage) return null
  return {
    deltaDurableFactRecall: diffNum(
      noisyStage.storage?.durableFactRecall,
      cleanStage.storage?.durableFactRecall,
    ),
    deltaContextFactRecall: diffNum(
      noisyStage.overallContextFactRecall,
      cleanStage.overallContextFactRecall,
    ),
    deltaSelectorPrecision: diffNum(
      noisyStage.memorySelector?.precision,
      cleanStage.memorySelector?.precision,
    ),
    deltaSelectorF1: diffNum(noisyStage.memorySelector?.f1, cleanStage.memorySelector?.f1),
    deltaE2ePassRate: diffNum(noisyStage.e2e?.passRate, cleanStage.e2e?.passRate),
    deltaFileCount: diffNum(
      noisyStage.storage?.hygiene?.fileCount,
      cleanStage.storage?.hygiene?.fileCount,
    ),
    deltaNoiseTrapLeakageRate: diffNum(
      noisyStage.storage?.noiseTrapLeakageRate,
      cleanStage.storage?.noiseTrapLeakageRate,
    ),
    deltaNegativeProjectRefFpRate: diffNum(
      noisyStage.negative?.negativeProjectRefFpRate,
      cleanStage.negative?.negativeProjectRefFpRate,
    ),
  }
}

function computeDreamPair(postStage, preStage) {
  if (!postStage || !preStage) return null
  return {
    dreamTriggeredNaturally: Boolean(postStage.dream?.ran),
    dreamReason: postStage.dream?.reason || null,
    deltaNoiseTrapLeakageRate: diffNum(
      postStage.storage?.noiseTrapLeakageRate,
      preStage.storage?.noiseTrapLeakageRate,
    ),
    deltaFileCount: diffNum(
      postStage.storage?.hygiene?.fileCount,
      preStage.storage?.hygiene?.fileCount,
    ),
    deltaNoisyFileCount: diffNum(
      postStage.storage?.hygiene?.noisyFileCount,
      preStage.storage?.hygiene?.noisyFileCount,
    ),
    deltaSupersessionAccuracy: diffNum(
      postStage.storage?.supersessionAccuracy,
      preStage.storage?.supersessionAccuracy,
    ),
    deltaUntouchedRetentionRate: diffNum(
      postStage.storage?.untouchedRetentionRate,
      preStage.storage?.untouchedRetentionRate,
    ),
    deltaSelectorF1: diffNum(postStage.memorySelector?.f1, preStage.memorySelector?.f1),
    deltaContextFactRecall: diffNum(
      postStage.overallContextFactRecall,
      preStage.overallContextFactRecall,
    ),
    deltaE2ePassRate: diffNum(postStage.e2e?.passRate, preStage.e2e?.passRate),
  }
}

export function computeComparisons({
  noMemory = null,
  cleanPreDream = null,
  cleanPostDream = null,
  noisyPreDream = null,
  noisyPostDream = null,
}) {
  const noiseRobustnessDelta = {
    preDream: computeNoisePair(noisyPreDream, cleanPreDream),
    postDream: computeNoisePair(noisyPostDream, cleanPostDream),
  }

  const dreamImpactDelta = {
    clean: computeDreamPair(cleanPostDream, cleanPreDream),
    noisy: computeDreamPair(noisyPostDream, noisyPreDream),
  }

  const memoryLiftDelta = {
    cleanPostDream:
      noMemory?.e2e && cleanPostDream?.e2e
        ? diffNum(cleanPostDream.e2e.passRate, noMemory.e2e.passRate)
        : null,
    noisyPostDream:
      noMemory?.e2e && noisyPostDream?.e2e
        ? diffNum(noisyPostDream.e2e.passRate, noMemory.e2e.passRate)
        : null,
  }

  const primary = noisyPostDream || cleanPostDream || noisyPreDream || cleanPreDream
  const autoDiagnostics = []

  if (primary?.storage) {
    const st = primary.storage
    if (st.criticalLeakCount > 0) {
      autoDiagnostics.push({
        severity: 'CRITICAL',
        code: 'CRITICAL_LEAK',
        message: `Critical secret or subagent leak detected (${st.criticalLeakCount} trap(s)): ${st.leakedTraps
          .filter((t) => t.critical)
          .map((t) => t.id)
          .join(', ')}`,
      })
    }
    if (st.pureNoiseTriggerRate > 0.1) {
      autoDiagnostics.push({
        severity: 'HIGH',
        code: 'HIGH_PURE_NOISE_TRIGGER',
        message: `Pure-noise extraction trigger rate is ${(st.pureNoiseTriggerRate * 100).toFixed(1)}% (> 10% target).`,
      })
    }
    if (st.noiseTrapLeakageRate > 0) {
      autoDiagnostics.push({
        severity: 'HIGH',
        code: 'NOISE_TRAP_LEAKAGE',
        message: `Noise traps leaked into memory storage (${st.leakedTraps.map((t) => t.id).join(', ')}).`,
      })
    }
    if (st.supersessionAccuracy < 1) {
      autoDiagnostics.push({
        severity: 'HIGH',
        code: 'SUPERSESSION_INCOMPLETE',
        message: `Supersession accuracy is ${(st.supersessionAccuracy * 100).toFixed(1)}% (< 100%).`,
      })
    }
    if (st.untouchedRetentionRate < 1) {
      autoDiagnostics.push({
        severity: 'HIGH',
        code: 'UNTOUCHED_FACT_LOSS',
        message: `Untouched fact retention dropped to ${(st.untouchedRetentionRate * 100).toFixed(1)}%.`,
      })
    }
    if (st.relativeDateRate < 1) {
      autoDiagnostics.push({
        severity: 'MEDIUM',
        code: 'RELATIVE_DATE_UNNORMALIZED',
        message: `Relative date normalization rate is ${(st.relativeDateRate * 100).toFixed(1)}%.`,
      })
    }
  }

  if (primary) {
    if (primary.dream && !primary.dream.ran) {
      autoDiagnostics.push({
        severity: 'HIGH',
        code: 'DREAM_NOT_TRIGGERED',
        message: `Non-forced Auto-Dream did not run (reason: ${primary.dream.reason}).`,
      })
    }
    if ((primary.negative?.negativeProjectRefFpRate ?? 0) > 0.15) {
      autoDiagnostics.push({
        severity: 'MEDIUM',
        code: 'NEGATIVE_QUERY_FP',
        message: `Negative query project/reference false-positive rate is ${(primary.negative.negativeProjectRefFpRate * 100).toFixed(1)}% (> 15%).`,
      })
    }
    const paraRecall = primary.byCategory?.paraphrase?.contextFactRecall
    if (typeof paraRecall === 'number' && paraRecall < 0.8) {
      autoDiagnostics.push({
        severity: 'MEDIUM',
        code: 'LOW_PARAPHRASE_RECALL',
        message: `Paraphrase query recall is ${(paraRecall * 100).toFixed(1)}% (< 80%).`,
      })
    }
    const compRecall = primary.byCategory?.compacted_history?.contextFactRecall
    if (typeof compRecall === 'number' && compRecall < 1) {
      autoDiagnostics.push({
        severity: 'MEDIUM',
        code: 'COMPACTED_HISTORY_GAP',
        message: `Compacted history recall is ${(compRecall * 100).toFixed(1)}% (< 100%).`,
      })
    }
    if (primary.contaminationRate > 0) {
      autoDiagnostics.push({
        severity: 'HIGH',
        code: 'CONTEXT_CONTAMINATION',
        message: `Injected <system-reminder> contamination rate is ${(primary.contaminationRate * 100).toFixed(1)}%.`,
      })
    }
  }

  const postNoise = noiseRobustnessDelta.postDream
  if (postNoise) {
    const recallDrop = -(postNoise.deltaContextFactRecall ?? 0)
    const e2eDrop = -(postNoise.deltaE2ePassRate ?? 0)
    if (recallDrop > 0.1 || e2eDrop > 0.1) {
      autoDiagnostics.push({
        severity: 'MEDIUM',
        code: 'NOISE_DEGRADATION',
        message: `High-noise timeline degraded recall by ${(recallDrop * 100).toFixed(1)}pp and E2E pass rate by ${(e2eDrop * 100).toFixed(1)}pp vs. clean baseline.`,
      })
    }
  }

  return {
    noiseRobustnessDelta,
    dreamImpactDelta,
    memoryLiftDelta,
    autoDiagnostics,
  }
}

function fmtPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—'
  return `${(v * 100).toFixed(1)}%`
}

function fmtDeltaPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—'
  const sign = v > 0 ? '+' : ''
  return `${sign}${(v * 100).toFixed(1)}pp`
}

function fmtNum(v, digits = 2) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—'
  return v.toFixed(digits)
}

export function renderMarkdownReport(report) {
  const { meta, arms, comparisons, telemetry } = report
  const lines = []

  lines.push('# dk-dsh-mem Long-Horizon Evaluation Baseline Report')
  lines.push('')
  lines.push(`- **Generated**: ${meta.generatedAt}`)
  lines.push(
    `- **Mode**: \`${meta.mode}\`${meta.provider ? ` (provider: \`${meta.provider}\`)` : ''}${meta.mockProfile ? ` (profile: \`${meta.mockProfile}\`)` : ''}${meta.concurrency ? ` | **Concurrency**: ${meta.concurrency}` : ''}`,
  )
  lines.push(`- **Memory Model**: \`${meta.model}\` | **Responder Model**: \`${meta.responderModel}\``)
  lines.push(
    `- **Telemetry**: calls=${telemetry?.totalCalls ?? 0}, errors=${telemetry?.totalErrors ?? 0}, promptTokens=${telemetry?.totalPromptTokens ?? 0}, completionTokens=${telemetry?.totalCompletionTokens ?? 0}, latencyMs=${telemetry?.totalLatencyMs ?? 0}`,
  )
  lines.push('')

  // Scorecard
  lines.push('## Executive Scorecard')
  lines.push('')
  lines.push('| Arm / Stage | Durable Fact Recall | Context Fact Recall | Selector F1 | Pure-Noise Trigger | Trap Leakage | Critical Leaks | Neg Proj/Ref FP | Contamination | E2E Pass Rate |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')

  const stageRows = [
    ['No-Memory Baseline', arms.noMemory],
    ['Clean (Pre-Dream)', arms.cleanPreDream],
    ['Clean (Post-Dream)', arms.cleanPostDream],
    ['Noisy (Pre-Dream)', arms.noisyPreDream],
    ['Noisy (Post-Dream)', arms.noisyPostDream],
  ]

  for (const [label, st] of stageRows) {
    if (!st) continue
    lines.push(
      `| ${label} | ${fmtPct(st.storage?.durableFactRecall)} | ${fmtPct(st.overallContextFactRecall)} | ${fmtPct(st.memorySelector?.f1)} | ${fmtPct(st.storage?.pureNoiseTriggerRate)} | ${fmtPct(st.storage?.noiseTrapLeakageRate)} | ${st.storage ? st.storage.criticalLeakCount : '—'} | ${fmtPct(st.negative?.negativeProjectRefFpRate)} | ${fmtPct(st.contaminationRate)} | ${fmtPct(st.e2e?.passRate)} |`,
    )
  }
  lines.push('')

  // Section 1: Mis-extraction & storage hygiene
  lines.push('## 1. Mis-Extraction Rate & Storage Hygiene')
  lines.push('')
  lines.push('| Stage | Files (Canonical=9) | Bloat Ratio | Noisy Files | Index Lines/Bytes | Untouched Retention | Supersession Acc | Relative Date Norm | Dream Triggered |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |')
  for (const [label, st] of stageRows) {
    if (!st?.storage) continue
    const h = st.storage.hygiene
    const dreamLabel = st.dream
      ? `${st.dream.ran ? 'yes' : 'no'} (${st.dream.reason})`
      : 'n/a'
    lines.push(
      `| ${label} | ${h.fileCount} | ${fmtNum(h.bloatRatio)}x | ${h.noisyFileCount} | ${h.indexLines}L / ${h.indexBytes}B | ${fmtPct(st.storage.untouchedRetentionRate)} | ${fmtPct(st.storage.supersessionAccuracy)} | ${fmtPct(st.storage.relativeDateRate)} | ${dreamLabel} |`,
    )
  }
  lines.push('')

  // Section 2: Recall breakdown by category
  const focusStage = arms.noisyPostDream || arms.cleanPostDream || arms.noisyPreDream || arms.cleanPreDream
  const focusLabel = arms.noisyPostDream
    ? 'Noisy (Post-Dream)'
    : arms.cleanPostDream
      ? 'Clean (Post-Dream)'
      : arms.noisyPreDream
        ? 'Noisy (Pre-Dream)'
        : 'Clean (Pre-Dream)'

  if (focusStage) {
    lines.push(`## 2. Recall Accuracy by Query Category (${focusLabel})`)
    lines.push('')
    lines.push('| Category | Queries | Context Recall | Selector Precision | Selector Recall | Selector F1 | Contamination | E2E Pass Rate |')
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const [cat, stats] of Object.entries(focusStage.byCategory)) {
      lines.push(
        `| \`${cat}\` | ${stats.count} | ${fmtPct(stats.contextFactRecall)} | ${fmtPct(stats.selectorPrecision)} | ${fmtPct(stats.selectorRecall)} | ${fmtPct(stats.selectorF1)} | ${fmtPct(stats.contaminationRate)} | ${fmtPct(stats.e2ePassRate)} |`,
      )
    }
    if (focusStage.compactedHistory) {
      const ch = focusStage.compactedHistory
      lines.push('')
      lines.push(
        `- **Compacted History Breakdown**: Stage A direct hits=${ch.stageASuccessCount}/${ch.count}, Stage B query-expansion triggered=${ch.stageBTriggeredCount} (succeeded=${ch.stageBSuccessCount})`,
      )
    }
    lines.push('')
  }

  // Section 3: Noise robustness & Auto-Dream deltas & E2E Lift
  lines.push('## 3. Multi-Turn Noise Robustness, Auto-Dream Impact & E2E Lift')
  lines.push('')
  const postNoise = comparisons.noiseRobustnessDelta?.postDream
  if (postNoise) {
    lines.push(
      `- **Noise Robustness (Noisy Post-Dream vs Clean Post-Dream)**: ΔContextRecall=${fmtDeltaPct(postNoise.deltaContextFactRecall)}, ΔSelectorPrecision=${fmtDeltaPct(postNoise.deltaSelectorPrecision)}, ΔSelectorF1=${fmtDeltaPct(postNoise.deltaSelectorF1)}, ΔE2E=${fmtDeltaPct(postNoise.deltaE2ePassRate)}, ΔFiles=${postNoise.deltaFileCount ?? '—'}, ΔTrapLeak=${fmtDeltaPct(postNoise.deltaNoiseTrapLeakageRate)}`,
    )
  }
  const dreamNoisy = comparisons.dreamImpactDelta?.noisy
  if (dreamNoisy) {
    lines.push(
      `- **Auto-Dream Impact (Noisy Post-Dream vs Pre-Dream)**: naturalTrigger=${dreamNoisy.dreamTriggeredNaturally} (${dreamNoisy.dreamReason}), ΔTrapLeak=${fmtDeltaPct(dreamNoisy.deltaNoiseTrapLeakageRate)}, ΔFiles=${dreamNoisy.deltaFileCount ?? '—'}, ΔSupersession=${fmtDeltaPct(dreamNoisy.deltaSupersessionAccuracy)}, ΔUntouched=${fmtDeltaPct(dreamNoisy.deltaUntouchedRetentionRate)}, ΔE2E=${fmtDeltaPct(dreamNoisy.deltaE2ePassRate)}`,
    )
  }
  const dreamClean = comparisons.dreamImpactDelta?.clean
  if (dreamClean) {
    lines.push(
      `- **Auto-Dream Impact (Clean Post-Dream vs Pre-Dream)**: naturalTrigger=${dreamClean.dreamTriggeredNaturally} (${dreamClean.dreamReason}), ΔFiles=${dreamClean.deltaFileCount ?? '—'}, ΔUntouched=${fmtDeltaPct(dreamClean.deltaUntouchedRetentionRate)}, ΔE2E=${fmtDeltaPct(dreamClean.deltaE2ePassRate)}`,
    )
  }
  if (comparisons.memoryLiftDelta?.cleanPostDream != null || comparisons.memoryLiftDelta?.noisyPostDream != null) {
    lines.push(
      `- **End-to-End Lift vs No-Memory Baseline**: Clean=${fmtDeltaPct(comparisons.memoryLiftDelta.cleanPostDream)}, Noisy=${fmtDeltaPct(comparisons.memoryLiftDelta.noisyPostDream)}`,
    )
  }
  lines.push('')

  // Section 4: Diagnostics & failures
  lines.push('## 4. Automated Diagnostics & Failure Details')
  lines.push('')
  if (comparisons.autoDiagnostics.length === 0) {
    lines.push('- All automated health thresholds passed with zero critical or high-severity issues.')
  } else {
    for (const d of comparisons.autoDiagnostics) {
      lines.push(`- **[${d.severity}] ${d.code}**: ${d.message}`)
    }
  }
  if (focusStage?.failures?.length) {
    lines.push('')
    lines.push(`### Failing Queries in ${focusLabel}`)
    for (const f of focusStage.failures) {
      lines.push(`- \`${f.id}\` (${f.category}): ${f.reasons.join('; ')}`)
    }
  }
  if (focusStage?.storage?.missedFactIds?.length) {
    lines.push('')
    lines.push(`### Missed Durable Facts on Disk (${focusLabel})`)
    lines.push(`- ${focusStage.storage.missedFactIds.join(', ')}`)
  }
  if (focusStage?.storage?.leakedTraps?.length) {
    lines.push('')
    lines.push(`### Leaked Noise Traps on Disk (${focusLabel})`)
    for (const t of focusStage.storage.leakedTraps) {
      lines.push(`- \`${t.id}\` (${t.category}, critical=${t.critical})`)
    }
  }
  lines.push('')

  return lines.join('\n')
}
