/**
 * Lossless infinite-session SQLite archive + FTS5 trigram search + <3-char CJK fallback.
 * Uses Node.js built-in `node:sqlite` DatabaseSync (zero external dependencies).
 */
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { normalizeScopeId } from './scope.js'

const MAX_TOOL_TEXT_CHARS = 8_000
const MAX_MESSAGE_TEXT_CHARS = 32_000

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'what', 'when', 'where',
  'which', 'have', 'has', 'had', 'was', 'were', 'are', 'you', 'your', 'our',
  'not', 'can', 'could', 'did', 'does', 'earlier', 'before', 'previously',
  'remember', 'forgot', 'last', 'time', 'about', 'please', 'tell', 'show',
  'session', 'sessions', 'message', 'messages', 'conversation', 'history',
  'turn', 'turns', 'noted', 'mentioned', 'discussed', 'decided', 'asked',
  'said', 'told', 'paired', 'associated', 'related', 'there', 'their',
  'these', 'those', 'been', 'being', 'would', 'should', 'will', 'just',
  'also', 'only', 'very', 'more', 'most', 'some', 'such', 'than', 'then',
  'them', 'they', 'into', 'over', 'again', 'still', 'here', 'code', 'value',
  'detail', 'details', 'info', 'information',
  'now', 'use', 'used', 'using', 'uses', 'current', 'currently', 'right',
  'make', 'need', 'want', 'work', 'works', 'working', 'run', 'runs', 'running',
  'actually', 'today',
])

const CJK_SPLIT_RE =
  /(?:之前|上次|前面|刚才|早先|当初|还记得|记得|忘了|忘记|提过|说过|聊过|决定过|定过|改过|请问|告诉我|什么|怎么|多少|哪个|哪里|哪些|我们|你们|他们|这个|那个|这些|那些|是不是|有没有|还是|因为|所以|然后|如果|可以|需要|一下|呢|吗|吧|啊|的|了|把|被|在|是|和|与|或)/g

const RETROSPECTIVE_RE =
  /(之前|上次|前面|刚才|早先|当初|还记得|忘了|忘记|提过|说过|聊过|决定过|定过|改过|历史|回溯|\bearlier\b|\bbefore\b|\bpreviously\b|\blast\s+time\b|\bremember\b|\bforgot\b|\bdiscussed\b|\bdecided\b|\bmentioned\b)/i

function truncateStoredText(kind, rawText) {
  const text = String(rawText ?? '')
  if (kind === 'tool') {
    if (text.length <= MAX_TOOL_TEXT_CHARS) return text
    const omitted = text.length - 7_800
    return `${text.slice(0, 6_000)}\n…[truncated ${omitted} chars]…\n${text.slice(-1_800)}`
  }
  if (text.length <= MAX_MESSAGE_TEXT_CHARS) return text
  const omitted = text.length - 30_000
  return `${text.slice(0, 20_000)}\n…[truncated ${omitted} chars]…\n${text.slice(-10_000)}`
}

export function hasRetrospectiveIntent(query) {
  if (typeof query !== 'string' || !query.trim()) return false
  return RETROSPECTIVE_RE.test(query)
}

export function isIdentifierTerm(term) {
  const t = String(term ?? '').trim()
  if (!t) return false
  return (
    /\d/.test(t) ||
    /[-_:/]/.test(t) ||
    /[a-z][A-Z]/.test(t) ||
    /^[A-Z][A-Z0-9._:/-]{1,}$/.test(t)
  )
}

function termPriorityTier(term) {
  if (isIdentifierTerm(term)) return 3
  if (/[^\x00-\x7F]/.test(term) || term.length >= 5) return 2
  return 1
}

export function extractSearchTerms(query) {
  if (typeof query !== 'string' || !query.trim()) return []
  const cleaned = query.trim()
  const candidates = []
  const seen = new Set()

  const addTerm = (raw) => {
    const t = raw.trim()
    if (!t) return
    const key = t.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ term: t, tier: termPriorityTier(t), idx: candidates.length })
  }

  // Extract ASCII identifiers / words / numbers (>= 3 chars, not stopwords)
  for (const m of cleaned.matchAll(/[a-zA-Z0-9][a-zA-Z0-9._:/-]{2,}/g)) {
    const token = m[0].replace(/^[-.:/]+|[-.:/]+$/g, '')
    if (token.length >= 3 && !STOPWORDS.has(token.toLowerCase())) {
      addTerm(token)
    }
  }

  // Extract CJK phrases (>= 2 chars) after stripping punctuation and particle words
  const nonAsciiSegments = cleaned
    .replace(/[a-zA-Z0-9._:/-]+/g, ' ')
    .split(/[，。？！、；：“”‘’（）【】《》\s,!?;:"'()\[\]{}<>+*=^~`]+/)

  for (const seg of nonAsciiSegments) {
    const parts = seg.replace(CJK_SPLIT_RE, ' ').split(/\s+/)
    for (const part of parts) {
      const chars = [...part.trim()]
      if (chars.length < 2) continue
      if (chars.length <= 6) {
        addTerm(part.trim())
      } else {
        addTerm(chars.slice(0, 6).join(''))
      }
    }
  }

  candidates.sort((a, b) => (b.tier - a.tier) || (a.idx - b.idx))
  return candidates.slice(0, 6).map((c) => c.term)
}

function makeSnippet(text, terms, maxLen = 320) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  const lower = clean.toLowerCase()
  let bestIdx = -1
  for (const t of terms) {
    if (!t) continue
    const idx = lower.indexOf(t.toLowerCase())
    if (idx >= 0) {
      bestIdx = idx
      break
    }
  }
  if (bestIdx < 0) {
    return `${clean.slice(0, maxLen - 1)}…`
  }
  const half = Math.floor(maxLen / 2)
  const start = Math.max(0, bestIdx - Math.floor(half / 2))
  const end = Math.min(clean.length, start + maxLen)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < clean.length ? '…' : ''
  return `${prefix}${clean.slice(start, end)}${suffix}`
}

function rowToEvent(row, terms = []) {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    sessionId: row.session_id,
    seq: row.seq,
    kind: row.kind,
    role: row.role,
    text: row.text,
    snippet: makeSnippet(row.text, terms),
    toolName: row.tool_name,
    createdAt: row.created_at,
  }
}

export function openHistoryStore(dataDir, { filename = 'history.sqlite' } = {}) {
  const dbPath = dataDir === ':memory:' ? ':memory:' : join(dataDir, filename)
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  }
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      cwd TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_scope ON sessions(scope_key, updated_at DESC);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      tool_name TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_events_scope_id ON events(scope_key, id);
    CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);

    CREATE TABLE IF NOT EXISTS compactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      shadowed_start INTEGER,
      shadowed_end INTEGER,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_compactions_scope ON compactions(scope_key, id DESC);
  `)

  db.exec('BEGIN IMMEDIATE')
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events_fts'").get()) {
      db.exec(`
        CREATE VIRTUAL TABLE events_fts USING fts5(
          text,
          content='events',
          content_rowid='id',
          tokenize='trigram'
        );
        INSERT INTO events_fts(events_fts) VALUES('rebuild');
        CREATE TRIGGER events_fts_insert AFTER INSERT ON events BEGIN
          INSERT INTO events_fts(rowid, text) VALUES (NEW.id, NEW.text);
        END;
        CREATE TRIGGER events_fts_delete AFTER DELETE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', OLD.id, OLD.text);
        END;
      `)
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    db.close()
    throw err
  }

  const stmtUpsertSession = db.prepare(`
    INSERT INTO sessions (id, scope_key, cwd, origin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      scope_key = excluded.scope_key,
      cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE sessions.cwd END,
      origin = CASE WHEN excluded.origin != '' THEN excluded.origin ELSE sessions.origin END,
      updated_at = max(sessions.updated_at, excluded.updated_at)
  `)

  const stmtInsertEvent = db.prepare(`
    INSERT OR IGNORE INTO events (scope_key, session_id, seq, kind, role, text, tool_name, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtSelectEventId = db.prepare(
    'SELECT id FROM events WHERE session_id = ? AND seq = ?',
  )
  const stmtTouchSession = db.prepare(
    'UPDATE sessions SET updated_at = max(updated_at, ?) WHERE id = ?',
  )

  const stmtInsertCompaction = db.prepare(`
    INSERT OR IGNORE INTO compactions (scope_key, session_id, seq, shadowed_start, shadowed_end, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  function upsertSession({ id, scopeKey, cwd = '', origin = '', nowMs = Date.now() }) {
    const safeScope = normalizeScopeId(scopeKey)
    stmtUpsertSession.run(String(id), safeScope, String(cwd || ''), String(origin || ''), nowMs, nowMs)
  }

  function recordEvent({
    scopeKey,
    sessionId,
    seq,
    kind,
    role,
    text,
    toolName = '',
    createdAt = Date.now(),
  }) {
    const safeScope = normalizeScopeId(scopeKey)
    const bounded = truncateStoredText(kind, text)
    if (!bounded.trim()) return null
    const info = stmtInsertEvent.run(
      safeScope,
      String(sessionId),
      Number(seq),
      String(kind),
      String(role),
      bounded,
      String(toolName || ''),
      Number(createdAt),
    )
    stmtTouchSession.run(Number(createdAt), String(sessionId))
    if (info.changes > 0) {
      return Number(info.lastInsertRowid)
    }
    const existing = stmtSelectEventId.get(String(sessionId), Number(seq))
    return existing ? Number(existing.id) : null
  }

  function recordCompaction({
    scopeKey,
    sessionId,
    seq,
    shadowedStart = null,
    shadowedEnd = null,
    summary,
    createdAt = Date.now(),
  }) {
    const safeScope = normalizeScopeId(scopeKey)
    const cleanSummary = truncateStoredText('compaction', summary)
    const info = stmtInsertCompaction.run(
      safeScope,
      String(sessionId),
      Number(seq),
      shadowedStart == null ? null : Number(shadowedStart),
      shadowedEnd == null ? null : Number(shadowedEnd),
      cleanSummary,
      Number(createdAt),
    )
    // Also index into events with kind='compaction' so events.id serves as a single monotonic watermark
    // and FTS5 searches cover compaction summaries seamlessly.
    const eventId = recordEvent({
      scopeKey: safeScope,
      sessionId,
      seq,
      kind: 'compaction',
      role: 'system',
      text: cleanSummary,
      createdAt,
    })
    return {
      inserted: info.changes > 0,
      eventId,
    }
  }

  function buildFilterClause({
    scopeKey,
    sessionId = null,
    beforeSeq = null,
    excludeSessionId = null,
    excludeCurrentSessionAfterSeq = null,
    includeTools = false,
  }) {
    const clauses = ['e.scope_key = ?']
    const args = [normalizeScopeId(scopeKey)]
    if (!includeTools) {
      clauses.push("e.kind != 'tool'")
    }
    if (sessionId !== null && sessionId !== undefined && sessionId !== '') {
      clauses.push('e.session_id = ?')
      args.push(String(sessionId))
    }
    if (beforeSeq !== null && beforeSeq !== undefined && Number.isFinite(Number(beforeSeq))) {
      clauses.push('e.seq < ?')
      args.push(Number(beforeSeq))
    }
    if (
      excludeSessionId !== null &&
      excludeSessionId !== undefined &&
      excludeSessionId !== '' &&
      excludeCurrentSessionAfterSeq !== null &&
      excludeCurrentSessionAfterSeq !== undefined &&
      Number.isFinite(Number(excludeCurrentSessionAfterSeq))
    ) {
      clauses.push('NOT (e.session_id = ? AND e.seq >= ?)')
      args.push(String(excludeSessionId), Number(excludeCurrentSessionAfterSeq))
    }
    return { whereSql: clauses.join(' AND '), args }
  }

  function buildTermPredicate(term) {
    const isShort = [...term].length < 3
    const weight = isIdentifierTerm(term) ? 3 : 1
    if (isShort) {
      return {
        sql: 'instr(lower(e.text), lower(?)) > 0',
        arg: term,
        weight,
      }
    }
    return {
      sql: 'e.id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)',
      arg: `"${term.replaceAll('"', '""')}"`,
      weight,
    }
  }

  function searchHistory(
    scopeKey,
    {
      query,
      sessionId = null,
      beforeSeq = null,
      excludeSessionId = null,
      excludeCurrentSessionAfterSeq = null,
      includeTools = false,
      limit = 10,
    } = {},
  ) {
    const raw = String(query ?? '').trim()
    if (!raw) return []
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10))
    const { whereSql, args } = buildFilterClause({
      scopeKey,
      sessionId,
      beforeSeq,
      excludeSessionId,
      excludeCurrentSessionAfterSeq,
      includeTools,
    })

    // Exact phrase search first when query is reasonably compact
    if (raw.length <= 120) {
      const exact = buildTermPredicate(raw)
      const rows = db
        .prepare(
          `SELECT e.* FROM events e
           WHERE ${whereSql} AND (${exact.sql})
           ORDER BY e.id DESC
           LIMIT ?`,
        )
        .all(...args, exact.arg, safeLimit)
      if (rows.length > 0) {
        return rows.map((r) => rowToEvent(r, [raw]))
      }
    }

    // Multi-term fallback when exact phrase yields 0 hits
    const terms = extractSearchTerms(raw)
    if (terms.length === 0) return []
    const preds = terms.map(buildTermPredicate)
    const scoreExpr = preds
      .map((p) => `(CASE WHEN ${p.sql} THEN ${p.weight} ELSE 0 END)`)
      .join(' + ')
    const orClause = preds.map((p) => `(${p.sql})`).join(' OR ')
    const termArgs = preds.map((p) => p.arg)

    let rows = db
      .prepare(
        `SELECT e.*, (${scoreExpr}) AS match_score
         FROM events e
         WHERE ${whereSql} AND (${orClause})
         ORDER BY match_score DESC, e.id DESC
         LIMIT ?`,
      )
      .all(...termArgs, ...args, ...termArgs, safeLimit)

    const topScore = Number(rows[0]?.match_score ?? 0)
    if (rows.length > 1 && topScore >= 3) {
      const minScore = Math.max(2, Math.ceil(topScore * 0.5))
      rows = rows.filter((r) => Number(r.match_score ?? 0) >= minScore)
    }

    return rows.map((r) => rowToEvent(r, terms))
  }

  function getEventsAround(scopeKey, sessionId, seq, radius = 3) {
    const safeScope = normalizeScopeId(scopeKey)
    const safeRadius = Math.max(0, Math.min(20, Number(radius) || 3))
    const targetSeq = Number(seq)
    if (!Number.isFinite(targetSeq)) return []

    const before = db
      .prepare(
        `SELECT * FROM events
         WHERE scope_key = ? AND session_id = ? AND seq < ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(safeScope, String(sessionId), targetSeq, safeRadius)
      .reverse()

    const fromSeq = db
      .prepare(
        `SELECT * FROM events
         WHERE scope_key = ? AND session_id = ? AND seq >= ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(safeScope, String(sessionId), targetSeq, safeRadius + 1)

    return [...before, ...fromSeq].map((r) => rowToEvent(r))
  }

  function getConversationTurnsSince(scopeKey, sessionId, afterEventId = 0, limit = 40) {
    const safeScope = normalizeScopeId(scopeKey)
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40))
    const rows = db
      .prepare(
        `SELECT * FROM events
         WHERE scope_key = ? AND session_id = ? AND id > ? AND kind IN ('user', 'assistant')
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(safeScope, String(sessionId), Number(afterEventId) || 0, safeLimit)
    return rows.map((r) => rowToEvent(r))
  }

  function getRecentScopeEvents(scopeKey, { afterEventId = 0, limit = 120, fallbackLimit = 60 } = {}) {
    const safeScope = normalizeScopeId(scopeKey)
    const safeAfter = Number(afterEventId) || 0
    let rows = db
      .prepare(
        `SELECT * FROM events
         WHERE scope_key = ? AND id > ? AND kind IN ('user', 'assistant')
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(safeScope, safeAfter, Math.max(1, Number(limit) || 120))

    if (rows.length === 0 && fallbackLimit > 0) {
      rows = db
        .prepare(
          `SELECT * FROM events
           WHERE scope_key = ? AND kind IN ('user', 'assistant')
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(safeScope, Math.max(1, Number(fallbackLimit) || 60))
    }

    rows.reverse()
    return rows.map((r) => rowToEvent(r))
  }

  function getSessionMaxEventId(scopeKey, sessionId) {
    const safeScope = normalizeScopeId(scopeKey)
    const row = db
      .prepare('SELECT coalesce(max(id), 0) AS maxId FROM events WHERE scope_key = ? AND session_id = ?')
      .get(safeScope, String(sessionId))
    return Number(row?.maxId ?? 0)
  }

  function getActivitySince(scopeKey, afterEventId = 0) {
    const safeScope = normalizeScopeId(scopeKey)
    const safeAfter = Number(afterEventId) || 0
    const row = db
      .prepare(
        `SELECT
           COUNT(DISTINCT CASE WHEN id > ? AND kind IN ('user', 'assistant', 'compaction') THEN session_id END) AS touchedSessions,
           SUM(CASE WHEN id > ? AND kind = 'user' THEN 1 ELSE 0 END) AS touchedTurns,
           SUM(CASE WHEN id > ? AND kind = 'compaction' THEN 1 ELSE 0 END) AS touchedCompactions,
           coalesce(MAX(id), 0) AS maxEventId
         FROM events
         WHERE scope_key = ?`,
      )
      .get(safeAfter, safeAfter, safeAfter, safeScope)

    return {
      touchedSessions: Number(row?.touchedSessions ?? 0),
      touchedTurns: Number(row?.touchedTurns ?? 0),
      touchedCompactions: Number(row?.touchedCompactions ?? 0),
      maxEventId: Number(row?.maxEventId ?? 0),
    }
  }

  function getCompactionsSince(scopeKey, { afterEventId = 0, limit = 10, sessionId = null } = {}) {
    const safeScope = normalizeScopeId(scopeKey)
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10))
    const safeAfter = Number(afterEventId) || 0

    let rows
    if (sessionId !== null && sessionId !== undefined && sessionId !== '') {
      rows = db
        .prepare(
          `SELECT c.*, e.id AS event_id
           FROM compactions c
           LEFT JOIN events e ON e.session_id = c.session_id AND e.seq = c.seq
           WHERE c.scope_key = ? AND c.session_id = ? AND coalesce(e.id, 9223372036854775807) > ?
           ORDER BY c.id DESC
           LIMIT ?`,
        )
        .all(safeScope, String(sessionId), safeAfter, safeLimit)
    } else {
      rows = db
        .prepare(
          `SELECT c.*, e.id AS event_id
           FROM compactions c
           LEFT JOIN events e ON e.session_id = c.session_id AND e.seq = c.seq
           WHERE c.scope_key = ? AND coalesce(e.id, 9223372036854775807) > ?
           ORDER BY c.id DESC
           LIMIT ?`,
        )
        .all(safeScope, safeAfter, safeLimit)
    }

    rows.reverse()
    return rows.map((r) => ({
      id: r.id,
      eventId: r.event_id ?? null,
      scopeKey: r.scope_key,
      sessionId: r.session_id,
      seq: r.seq,
      shadowedStart: r.shadowed_start,
      shadowedEnd: r.shadowed_end,
      summary: r.summary,
      createdAt: r.created_at,
    }))
  }

  function getSessionShadowCutoff(sessionId) {
    const row = db
      .prepare('SELECT MAX(shadowed_end) AS cutoff FROM compactions WHERE session_id = ?')
      .get(String(sessionId))
    return row?.cutoff == null ? null : Number(row.cutoff)
  }

  function getScopeStats(scopeKey) {
    const safeScope = normalizeScopeId(scopeKey)
    const sRow = db
      .prepare('SELECT COUNT(*) AS count FROM sessions WHERE scope_key = ?')
      .get(safeScope)
    const eRow = db
      .prepare('SELECT COUNT(*) AS count FROM events WHERE scope_key = ?')
      .get(safeScope)
    const cRow = db
      .prepare('SELECT COUNT(*) AS count FROM compactions WHERE scope_key = ?')
      .get(safeScope)
    return {
      sessions: Number(sRow?.count ?? 0),
      events: Number(eRow?.count ?? 0),
      compactions: Number(cRow?.count ?? 0),
    }
  }

  function close() {
    db.close()
  }

  return {
    dbPath,
    upsertSession,
    recordEvent,
    recordCompaction,
    searchHistory,
    getEventsAround,
    getConversationTurnsSince,
    getRecentScopeEvents,
    getSessionMaxEventId,
    getActivitySince,
    getCompactionsSince,
    getSessionShadowCutoff,
    getScopeStats,
    close,
  }
}
