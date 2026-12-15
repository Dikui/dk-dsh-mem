# dk-dsh-mem

Standalone, strictly headless (`no-UI`, zero external runtime npm dependencies) DeepSeek Harness (`dsh >= 0.3.0-rc.1`) plugin providing:

1. **Claude Code-style Auto-Memory**
   - Workspace/scope-isolated `MEMORY.md` pointer index (strictly capped at 200 lines / 25,000 UTF-8 bytes)
   - Four typed YAML frontmatter `.md` topic files (`user | feedback | project | reference`)
   - Point-in-time freshness/staleness warnings (>1 day)
   - Metadata-only sidecar manifest selection (`<= 5` files) + per-compaction-segment deduplication
   - Tool-write deduplicated background extraction (`extractMemories`) with partial-update body preservation & secret filtering

2. **Auto-Dream Offline Consolidation**
   - 3-gate scheduler hardened for both multi-session & infinite single-session conversations (`>= 24h` since last Dream AND `touchedSessions >= 5 || touchedTurns >= 20 || touchedCompactions >= 3`, plus `.consolidation-lock`)
   - 4-phase consolidation (`Orient -> Gather Signal -> Consolidate -> Prune & Index`)
   - `.archive/` soft-archiving, `.dream-backup/` rollback snapshots, >50% non-forced wipeout guard, and post-Dream cursor synchronization

3. **Lossless Infinite Sessions**
   - Built-in `node:sqlite` (`DatabaseSync` + WAL + FTS5 `trigram` + `<3`-char CJK fallback) archiving all non-subagent conversation events and compaction summaries
   - Pre-compaction extraction flush (`compaction/start`) and post-compaction `MEMORY.md` re-injection (`session.surface.replaceGeneration`)
   - Zero-LLM & sidecar-assisted historical recall on retrospective queries over compacted history

4. **Native DSH Capabilities & Headless API**
   - Tools: `memory_list`, `memory_read`, `memory_write`, `memory_delete`, `history_search`
   - Slash commands: `/memory`, `/dream`, `/recall`
   - Cordis service: `ctx.provide('dkMemory', service)`
   - Optional owner-only HTTP routes (when `connection` is present): `GET /api/dk-dsh-mem/status`, `POST /api/dk-dsh-mem/memory`, `POST /api/dk-dsh-mem/history`

## Installation

```bash
dsh plugin --profile web add /path/to/dk-dsh-mem
# Works with desktop, tui, and headless profiles too:
dsh plugin --profile tui add /path/to/dk-dsh-mem
dsh plugin --profile headless add /path/to/dk-dsh-mem
```

## Verification

```bash
npm run check
npm test
npm run eval:memory
npm run eval:long-horizon
npm run probe
```

### Live Long-Horizon Quality Evaluation

Evaluate real-model mis-extraction rate, recall precision/F1, multi-turn noise robustness, Auto-Dream consolidation delta, and end-to-end answer compliance:

```bash
# Local DSH logged-in model (e.g. deepseek-official / deepseek-flash)
npm run eval:long-horizon:dsh

# DeepSeek API
DEEPSEEK_API_KEY=... node scripts/eval-long-horizon.mjs --live

# Any OpenAI-compatible provider
LLM_API_KEY=... LLM_BASE_URL=https://api.openai.com/v1 LLM_MODEL=gpt-4o-mini RESPONDER_MODEL=gpt-4o-mini \
  node scripts/eval-long-horizon.mjs --live
```
