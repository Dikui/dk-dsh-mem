# `dsh-memory-engine/v1` Protocol Specification

`dsh-memory-engine/v1` defines the standard Cordis service contract between a host runtime (such as `dk-dsh-bots`) and a pluggable long-term memory engine (such as `dk-dsh-mem`).

By decoupling short-term window management (compaction, checkpoints, part switches, lossless chat indexing) in the host from long-term memory governance (topic extraction, sidecar relevance selection, Auto-Dream consolidation, backup/rollback) in the engine, hosts and memory engines can evolve and hot-swap independently without modifying DSH core.

---

## 1. Cordis Service Registration

A memory engine plugin registers a Cordis service named `memoryEngine`:

```js
ctx.provide('memoryEngine', {
  protocol: 'dsh-memory-engine/v1',
  major: 1,
  engineId: 'dk-dsh-mem',
  version: '0.0.1',
  capabilities: {
    multiScope: true,
    customStorageDir: true,
    externalHistory: true,
    pinnedHardLock: true,
    autoDream: true,
    backupRollback: true,
  },
  createHost(adapter) { /* returns MemoryHostHandle */ },
})
```

Hosts consume it reactively via `ctx.inject(['memoryEngine'], ...)` and validate it with `isMemoryEngineV1(candidate)`.

---

## 2. `ScopeDescriptor`

```ts
interface ScopeDescriptor {
  scopeKey: string       // Stable identifier, e.g. "bot:b1", "group:r1", "team"
  label?: string         // Human-readable name used in multi-scope context headers
  kind?: string          // Host category: "bot" | "group" | "team" | "workspace"
  storageDir?: string    // Optional isolated physical directory for this scope's Markdown & metadata
  readonly?: boolean     // When true, all mutations/extraction/dreaming refuse or skip this scope
}
```

- When `storageDir` is provided, the engine stores all topic files, `MEMORY.md`, `.memory-meta.json`, `.archive/`, `.dream-backup/`, and `.consolidation-lock` directly inside `storageDir` rather than `<dataDir>/scopes/<scopeKey>`.
- Hosts with private/isolated entities (e.g. Private Bots) should pass `storageDir` inside that entity's protected directory tree.

---

## 3. `MemoryHostAdapter` (Host -> Engine)

Validated at runtime by `validateHostAdapter(adapter)`.

| Field | Required | Description |
| :--- | :--- | :--- |
| `hostId` | Yes | Identifier of the host (e.g. `'dk-dsh-bots'`). |
| `dataDir` | Yes | Default root storage directory when a scope omits `storageDir`. |
| `complete(req)` | Yes | Single LLM completion entrypoint: `({ scopeKey, sessionId, purpose, system, messages, modelSelection, signal }) => Promise<{ reply: string }>`. `purpose` is `'select' \| 'extract' \| 'dream' \| 'expand'`. |
| `resolveContext(req)` | Yes | `({ sessionId, session, scopeId }) => PromiseOrValue<{ writeScope, readScopes?, allowExtract?, allowAutoRecall? } \| null>`. Returning `null` ignores the session. |
| `history` | No | External `MemoryHistoryAdapter` (replaces built-in `history.sqlite` so there is a single history truth). |
| `guards` | No | `{ containsSecret?(text), isRecentlyDeleted?(candidate), onMemoryChanged?(event) }`. |
| `selectorTimeoutMs` | No | Sidecar selection timeout in ms (default `4000`, fail-open). |
| `expandTimeoutMs` | No | Retrospective query expansion timeout in ms (default `4000`, fail-open). |
| `extractDebounceMs` | No | Post-turn extraction debounce in ms (default `1500`; `0` runs immediately). |
| `autoDreamEnabled` | No | Enable 3-gate Auto-Dream after extraction/compaction (default `true`). |
| `now` | No | Clock function `() => number` for deterministic testing. |

### `MemoryHistoryAdapter` (Optional)

When supplied, the engine **does not open** its own SQLite database and calls these async/sync methods instead:

- `getConversationTurnsSince(scopeKey, sessionId, afterCursor, limit, opts)` (`opts?.trustedOnly`: when `true`, host omits untrusted/external IM or API-laundered prompts and their assistant turn clusters)
- `getRecentScopeEvents(scopeKey, { afterEventId, limit, fallbackLimit, trustedOnly })`
- `getCompactionsSince(scopeKey, { afterEventId, limit, sessionId })`
- `getActivitySince(scopeKey, afterEventId)` -> `{ touchedSessions, touchedTurns, touchedCompactions, maxEventId }`
- `searchHistory(scopeKey, { query, sessionId, beforeSeq, excludeSessionId, excludeCurrentSessionAfterSeq, includeTools, limit })`
- `getEventsAround(scopeKey, sessionId, seq, radius)`
- `getSessionShadowCutoff(sessionId)` -> `number | null`
- `getScopeStats(scopeKey)` -> `{ sessions, events, compactions }`
- `getSessionMaxEventId(scopeKey, sessionId)` -> `number`

---

## 4. `MemoryHostHandle` (Engine -> Host)

### Lifecycle Methods

- `onSessionEvent(session, event)` — forwards events when using engine-owned SQLite (no-op if external `adapter.history` is provided).
- `prepareTurn({ sessionId, session, turn, epoch, userText, modelSelection, signal })` — returns `null` or:
  ```js
  {
    writeScope,
    readScopes,
    residentIndex,       // string (empty unless epoch changed, invalidated, or first turn)
    recalledMemories,    // selected topic memory objects
    recalledText,        // formatted relevant memories block
    historicalExcerpts,  // retrieved L1 excerpts (Stage A/B)
    historyText,         // formatted excerpts block
    renderedText,        // combined text fallback
    indexIncluded,       // boolean
    selectedFiles,       // string[]
    historyCount,        // number
  }
  ```
  - **Confirmation fast-path**: trivial short acknowledgements (e.g. `"好"`, `"好的"`, `"继续"`, `"ok"`, `"thanks"`) bypass sidecar LLM calls with 0ms overhead.
  - **Sidecar timeout fail-open**: sidecar selection aborts cleanly at `selectorTimeoutMs` (default 4s) and returns without blocking the main turn.
  - **Chunked output**: hosts place `residentIndex` at segment/epoch opening (frozen for prefix KV cache reuse) and `recalledText` / `historyText` per turn.
- `onTurnEnd({ sessionId, session, turn, manualWriteInTurn, modelSelection })` — triggers debounced post-turn extraction (skipped when `manualWriteInTurn` is true or `allowExtract === false`) and evaluates 3-gate Auto-Dream.
- `flushBeforeCompaction({ sessionId, session, reason, timeoutMs, modelSelection, signal })` — **must be awaited by the host before compaction or part switching** (default `8000ms` bounded timeout) so tail-turn preferences/rules are committed to `MEMORY.md` before handoff notes or new segments freeze it.
- `invalidateSession(sessionId)` — clears surfaced caches so the next turn re-injects `residentIndex`.
- `setActiveTurn(sessionId, turn)` / `getActiveTurn(sessionId)`.

### Scope CRUD, Governance & Tool Factories

- `list(scope)` / `read(scope, file)` / `write(scope, input, opts)` / `delete(scope, file, opts)`
- `setPinned(scope, file, pinned)` — sets/clears frontmatter `pinned: true` and rebuilds `MEMORY.md`
- `extract(scope, sessionId, opts)`
- `dream(scope, opts)` / `checkDream(scope, opts)`
- `listBackups(scope)` / `rollback(scope, backupId)`
- `archiveScope(scope, targetDir)` — moves a deleted entity's memory directory safely
- `getPromptGuidance({ toolNames, historyToolName })` — static prompt rules matching active tool names
- `getToolDefinitions({ resolveScopeForTool, includeHistorySearch })` — factory returning DSH-compatible tool definitions (`memory_list`, `memory_read`, `memory_write`, `memory_delete`, and optional `history_search`)
- `dispose()` — stops pending timers and closes engine-owned resources

---

## 5. `pinned: true` Immutability Guarantee

Memory topic files with YAML frontmatter `pinned: true`:
1. Sort to the top of `MEMORY.md` with `[pinned]`.
2. Are hard-locked at the storage layer (`protectPinned: true` rejects modifications/deletions with `code: 'PINNED_MEMORY'`) and ignored by `extractMemories` and `runAutoDream`, even if an LLM explicitly requests deleting or overwriting them.
3. Can only be modified or unpinned via explicit user/panel action or explicit tool calls (`protectPinned: false`).
