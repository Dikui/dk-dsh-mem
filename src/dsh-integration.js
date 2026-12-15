/**
 * Native DeepSeek Harness (dsh 0.3.0-rc.2) runtime integration for dk-dsh-mem:
 * - session/event lossless archiving + compaction flush
 * - agent/pre-step <system-reminder> injection + post-compaction re-injection
 * - agent/turn-stopping tool-write deduplicated background extraction & Auto-Dream
 * - static systemPrompt section (preserves prompt prefix KV cache)
 * - 5 native tools (memory_list, memory_read, memory_write, memory_delete, history_search)
 * - 3 native slash commands (/memory, /dream, /recall)
 */
import { randomUUID } from 'node:crypto'
import { extractTextFromContent } from './service.js'
import { MEMORY_TYPES, sanitizeMemoryFile } from './memory-store.js'
import { isSubagentSession } from './scope.js'

const PLUGIN_NAME = 'dk-dsh-mem'

const GUIDANCE_TEXT = [
  '## Persistent Auto-Memory & Lossless History',
  'Automatic long-term memory is active across sessions and compactions for this workspace:',
  '- Background extraction and Auto-Dream consolidation automatically maintain `MEMORY.md` and typed topic files (`user`, `feedback`, `project`, `reference`).',
  '- When the user explicitly asks to remember, update, or forget a durable fact or preference, call `memory_write` or `memory_delete` directly using descriptive `<type>_<topic>.md` filenames (preserving untouched facts when updating an existing file). Never ask the user to edit `.md` files manually, and never store secrets or API keys.',
  '- Injected memories are point-in-time observations rather than live truth; verify claims marked stale against current files before acting.',
  '- All prior turns and compacted messages are archived losslessly in SQLite FTS5. Call `history_search` whenever earlier identifiers, design choices, or compacted conversation details are needed.',
].join('\n')

function createMemoryReminderMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([
      Object.freeze({ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }),
    ]),
    source: Object.freeze({
      kind: PLUGIN_NAME,
      form: 'snapshot',
      sections: Object.freeze([Object.freeze({ name: PLUGIN_NAME, text })]),
    }),
  })
}

function extractCurrentUserPrompt(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'user' && m?.source?.kind === 'user') {
      const text = extractTextFromContent(m.content)
      if (text) return text
    }
  }
  return ''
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

function buildToolDefinitions(service) {
  const resolveExecScope = (args, exec) =>
    service.resolveScope({
      session: exec?.agent?.session,
      scopeId: args?.scope_id,
    })

  const currentTurnOf = (exec) => {
    const sessionId = exec?.agent?.session?.id
    if (!sessionId) return undefined
    const t = service.getActiveTurn(sessionId)
    return t == null ? undefined : t
  }

  return [
    {
      name: 'memory_list',
      description:
        'List the Auto-Memory index (MEMORY.md) and metadata of durable memory topic files for the active workspace or explicit scope.',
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
      presentCall: (args) => presentToolCall('List Auto-Memory', args?.type || args?.scope_id),
      async execute(args, exec) {
        const scope = resolveExecScope(args, exec)
        const listed = await service.listMemories(scope.scopeKey)
        const filtered = args?.type
          ? listed.memories.filter((m) => m.type === args.type)
          : listed.memories
        return {
          scopeKey: listed.scopeKey,
          indexLines: listed.index.lines,
          indexBytes: listed.index.bytes,
          indexTruncated: listed.index.truncated,
          memories: filtered.map((m) => ({
            file: m.file,
            name: m.name,
            type: m.type,
            description: m.description,
            modified: m.modified,
            ageDays: m.ageDays,
            stale: m.stale,
          })),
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
        const scope = resolveExecScope(args, exec)
        const item = service.readMemory(scope.scopeKey, args.file)
        if (!item) {
          return {
            found: false,
            scopeKey: scope.scopeKey,
            file: sanitizeMemoryFile(args.file),
          }
        }
        return {
          found: true,
          scopeKey: scope.scopeKey,
          file: item.file,
          name: item.name,
          type: item.type,
          description: item.description,
          modified: item.modified,
          stale: item.stale,
          staleWarning: item.staleWarning,
          content: item.content,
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
            description:
              'Optional target filename such as feedback_code_style.md. Omit for automatic descriptive naming.',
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
          },
          required: ['saved', 'scopeKey', 'file', 'type', 'name'],
        },
        render: jsonTextOutputRender,
      },
      presentCall: (args) => presentToolCall('Save Memory', args?.file || args?.name),
      async execute(args, exec) {
        const scope = resolveExecScope(args, exec)
        const written = await service.writeMemory(
          scope.scopeKey,
          {
            file: args.file,
            name: args.name,
            type: args.type,
            description: args.description,
            content: args.content,
          },
          {
            sessionId: exec?.agent?.session?.id,
            turn: currentTurnOf(exec),
            label: scope.label,
            rootPath: scope.rootPath,
          },
        )
        return {
          saved: true,
          scopeKey: scope.scopeKey,
          file: written.file,
          type: written.type,
          name: written.name,
          modified: written.modified,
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
        const scope = resolveExecScope(args, exec)
        const safeFile = sanitizeMemoryFile(args.file)
        const deleted = await service.deleteMemory(scope.scopeKey, safeFile, {
          archive: true,
          sessionId: exec?.agent?.session?.id,
          turn: currentTurnOf(exec),
        })
        return {
          deleted,
          scopeKey: scope.scopeKey,
          file: safeFile,
        }
      },
    },

    {
      name: 'history_search',
      description:
        'Search the lossless SQLite FTS5 archive of all user/assistant messages and compaction summaries across infinite sessions and compactions, or inspect events around a specific seq.',
      host: 'independent',
      isConcurrencySafe: () => true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            description: 'Exact identifier, phrase, or CJK/English keywords to search for.',
          },
          session_id: {
            type: 'string',
            description: 'Optional session ID filter (required when using around_seq).',
          },
          around_seq: {
            type: 'integer',
            description: 'Optional event sequence number to inspect neighboring conversation context.',
          },
          radius: {
            type: 'integer',
            description: 'Number of neighboring events before/after around_seq (1 to 20, default 3).',
          },
          include_tools: {
            type: 'boolean',
            description: 'Whether to include archived tool/result outputs in keyword search.',
          },
          limit: {
            type: 'integer',
            description: 'Maximum search hits to return (1 to 20, default 6).',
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
        const scope = resolveExecScope(args, exec)
        if (args?.around_seq != null) {
          const targetSession = String(args.session_id || exec?.agent?.session?.id || '').trim()
          if (!targetSession) {
            return { scopeKey: scope.scopeKey, mode: 'around', count: 0, results: [] }
          }
          const radius = Math.max(0, Math.min(20, Number(args.radius ?? 3) || 3))
          const rows = service.getHistoryAround(
            scope.scopeKey,
            targetSession,
            Number(args.around_seq),
            radius,
          )
          return {
            scopeKey: scope.scopeKey,
            mode: 'around',
            count: rows.length,
            results: rows,
          }
        }

        const query = String(args?.query ?? '').trim()
        if (!query) {
          return { scopeKey: scope.scopeKey, mode: 'search', count: 0, results: [] }
        }
        const limit = Math.max(1, Math.min(20, Number(args?.limit ?? 6) || 6))
        const rows = service.searchHistory(scope.scopeKey, {
          query,
          sessionId: args?.session_id || null,
          includeTools: args?.include_tools === true,
          limit,
        })
        return {
          scopeKey: scope.scopeKey,
          mode: 'search',
          count: rows.length,
          results: rows,
        }
      },
    },
  ]
}

function buildCommands(service) {
  const scopeFromInvocation = (invocation) =>
    service.resolveScope({ session: invocation?.agent?.session })

  return [
    {
      definitionId: `${PLUGIN_NAME}/memory`,
      name: 'memory',
      description: 'Inspect or manage dk-dsh-mem Auto-Memory and backups for the active scope.',
      input: {
        hint: '[status|list|read <file>|delete <file>|extract|rollback [backupId]]',
      },
      async handler(invocation) {
        const scope = scopeFromInvocation(invocation)
        const raw = String(invocation?.rawInput ?? '').trim()
        const parts = raw ? raw.split(/\s+/) : []
        const sub = (parts[0] || 'list').toLowerCase()
        const arg1 = parts[1]

        if (sub === 'list' || sub === 'status') {
          const listed = await service.listMemories(scope.scopeKey)
          const stats = service.getScopeStats(scope.scopeKey)
          const gate = service.checkDreamEligibility(scope.scopeKey)
          const lines = [
            `Scope: ${scope.scopeKey} (${scope.label})`,
            `MEMORY.md: ${listed.index.lines}/200 lines, ${listed.index.bytes}/25000 bytes`,
            `Memories (${listed.memories.length}):`,
            ...listed.memories.map(
              (m) => `- ${m.file} [${m.type}] ${m.name}${m.stale ? ` (${m.ageDays}d stale)` : ''}`,
            ),
            `History archive: ${stats.sessions} sessions, ${stats.events} events, ${stats.compactions} compactions`,
            `Auto-Dream: last=${listed.meta.lastConsolidatedAt ? new Date(listed.meta.lastConsolidatedAt).toISOString() : 'never'}, eligible=${gate.eligible} (${gate.reason}), backups=${listed.backups.length}`,
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'read') {
          if (!arg1) return { kind: 'error', text: 'Usage: /memory read <file>' }
          try {
            const mem = service.readMemory(scope.scopeKey, arg1)
            if (!mem) return { kind: 'error', text: `Memory file not found: ${arg1}` }
            return {
              kind: 'success',
              text: `[${mem.file}] type=${mem.type} modified=${mem.modified}\n${mem.stale ? `Warning: ${mem.staleWarning}\n` : ''}\n${mem.content}`,
            }
          } catch (err) {
            return { kind: 'error', text: err.message }
          }
        }

        if (sub === 'delete') {
          if (!arg1) return { kind: 'error', text: 'Usage: /memory delete <file>' }
          try {
            const ok = await service.deleteMemory(scope.scopeKey, arg1, { archive: true })
            return ok
              ? { kind: 'success', text: `Deleted (soft-archived): ${arg1}` }
              : { kind: 'error', text: `Memory file not found: ${arg1}` }
          } catch (err) {
            return { kind: 'error', text: err.message }
          }
        }

        if (sub === 'extract') {
          const sessionId = invocation?.agent?.session?.id
          if (!sessionId) return { kind: 'error', text: 'No active session to extract from.' }
          const res = await service.extractNow(scope.scopeKey, sessionId, {
            signal: invocation?.signal,
          })
          return {
            kind: 'success',
            text: `Extraction (${res.reason}): written=${res.written}, deleted=${res.deleted}`,
          }
        }

        if (sub === 'rollback') {
          try {
            const res = await service.rollback(scope.scopeKey, arg1 || null)
            return {
              kind: 'success',
              text: `Restored Dream backup ${res.backupId} (${res.fileCount} memory files).`,
            }
          } catch (err) {
            return { kind: 'error', text: err.message }
          }
        }

        return {
          kind: 'error',
          text: 'Unknown /memory subcommand. Use: status | list | read <file> | delete <file> | extract | rollback [backupId]',
        }
      },
    },

    {
      definitionId: `${PLUGIN_NAME}/dream`,
      name: 'dream',
      description: 'Run or inspect 3-gate, 4-phase Auto-Dream offline memory consolidation.',
      input: {
        hint: '[check|force]',
      },
      async handler(invocation) {
        const scope = scopeFromInvocation(invocation)
        const sub = (String(invocation?.rawInput ?? '').trim().split(/\s+/)[0] || 'force').toLowerCase()

        if (sub === 'check') {
          const gate = service.checkDreamEligibility(scope.scopeKey)
          return {
            kind: 'success',
            text: `Dream check [${scope.scopeKey}]: eligible=${gate.eligible} (${gate.reason}), hoursSinceLast=${gate.hoursSinceLast ?? 'never'}, sessions=${gate.activity.touchedSessions}/${gate.thresholds.minSessions}, turns=${gate.activity.touchedTurns}/${gate.thresholds.minTurns}, compactions=${gate.activity.touchedCompactions}/${gate.thresholds.minCompactions}`,
          }
        }

        const res = await service.dreamNow(scope.scopeKey, {
          force: true,
          signal: invocation?.signal,
        })
        if (!res.ran) {
          return { kind: 'error', text: `Auto-Dream skipped (${res.reason}).` }
        }
        return {
          kind: 'success',
          text: `Auto-Dream complete [${scope.scopeKey}]: updated=${res.updated}, deleted=${res.deleted}${res.backupId ? `, backup=${res.backupId}` : ''}\n${res.summary || ''}`.trim(),
        }
      },
    },

    {
      definitionId: `${PLUGIN_NAME}/recall`,
      name: 'recall',
      description: 'Search lossless archived session history via FTS5 (zero LLM calls).',
      input: {
        hint: '<query> [--tools]',
      },
      async handler(invocation) {
        const scope = scopeFromInvocation(invocation)
        const raw = String(invocation?.rawInput ?? '').trim()
        const includeTools = /(?:^|\s)--tools(?:\s|$)/.test(raw)
        const query = raw.replace(/(?:^|\s)--(?:tools|all)(?=\s|$)/g, ' ').trim()
        if (!query) {
          return { kind: 'error', text: 'Usage: /recall <query> [--tools]' }
        }
        const hits = service.searchHistory(scope.scopeKey, {
          query,
          includeTools,
          limit: 8,
        })
        if (hits.length === 0) {
          return { kind: 'success', text: `No archived history matches "${query}" in scope ${scope.scopeKey}.` }
        }
        const formatted = hits.map(
          (h) => `- [${h.sessionId} #${h.seq} ${h.role}${h.toolName ? `:${h.toolName}` : ''}] ${h.snippet}`,
        )
        return { kind: 'success', text: formatted.join('\n') }
      },
    },
  ]
}

export function attachDshIntegration(ctx, service, config = {}) {
  ctx.on('session/event', (session, event) => {
    try {
      service.recordSessionEvent(session, event)
    } catch (err) {
      ctx.logger?.warn?.(`dk-dsh-mem session/event failed: ${String(err)}`)
    }
  })

  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal, modelSelection }, next) => {
      if (agent?.session?.id && !isSubagentSession(agent.session)) {
        service.resolveScope({ session: agent.session })
        // Ensure service has a state entry with activeTurn tracked BEFORE step tools execute
        if (Number.isFinite(turn)) {
          // Track turn cleanly if state exists; prepareTurnContext creates/updates too
          service.setActiveTurn(agent.session.id, turn)
        }
      }

      const decision = await next()
      if (!decision || decision.kind === 'reject' || signal?.aborted) {
        return decision
      }
      if (step !== 1 || !agent?.session || isSubagentSession(agent.session)) {
        return decision
      }

      try {
        const userText = extractCurrentUserPrompt(decision.messages)
        const reminder = await service.prepareTurnContext({
          agent,
          session: agent.session,
          turn,
          step,
          userText,
          modelSelection,
          signal,
        })
        if (Number.isFinite(turn)) {
          service.setActiveTurn(agent.session.id, turn)
        }
        if (!reminder?.text) return decision
        return {
          ...decision,
          messages: [...decision.messages, createMemoryReminderMessage(reminder.text)],
        }
      } catch (err) {
        ctx.logger?.warn?.(`dk-dsh-mem agent/pre-step failed: ${String(err)}`)
        return decision
      }
    },
    { prepend: true },
  )

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (!agent?.session || isSubagentSession(agent.session)) return
    const pending = service.onTurnEnd({ agent, session: agent.session, turn })
    if (config?.awaitExtractOnTurnStop === true) {
      await pending
    } else {
      void pending.catch((err) => {
        ctx.logger?.warn?.(`dk-dsh-mem turn-stopping background task failed: ${String(err)}`)
      })
    }
  })

  ctx.inject(['systemPrompt'], (subCtx) => {
    service.capabilities.systemPrompt = true
    const disposeSection = subCtx.systemPrompt.section({
      name: `${PLUGIN_NAME}:guidance`,
      order: 2950,
      interpolate: false,
      text: GUIDANCE_TEXT,
    })
    subCtx.effect(() => () => {
      service.capabilities.systemPrompt = false
      disposeSection()
    }, `${PLUGIN_NAME}:systemPrompt`)
  })

  ctx.inject(['tools'], (subCtx) => {
    service.capabilities.tools = true
    const disposers = buildToolDefinitions(service).map((tool) => subCtx.tools.register(tool))
    subCtx.effect(() => () => {
      service.capabilities.tools = false
      for (const dispose of disposers) dispose()
    }, `${PLUGIN_NAME}:tools`)
  })

  ctx.inject(['commands'], (subCtx) => {
    service.capabilities.commands = true
    const disposers = buildCommands(service).map((cmd) => subCtx.commands.register(cmd))
    subCtx.effect(() => () => {
      service.capabilities.commands = false
      for (const dispose of disposers) dispose()
    }, `${PLUGIN_NAME}:commands`)
  })
}
