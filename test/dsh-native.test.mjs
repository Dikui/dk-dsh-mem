import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { apply, inject, name as pluginName } from '../index.js'

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function assertDshJsonSchema(node, path = 'schema') {
  assert.equal(typeof node, 'object', `${path} must be object`)
  assert.notEqual(node, null)
  for (const key of Object.keys(node)) {
    assert.ok(
      ALLOWED_SCHEMA_KEYWORDS.has(key),
      `${path}.${key} is NOT supported by DSH checkSchemaNode`,
    )
  }
  if (node.properties) {
    for (const [k, v] of Object.entries(node.properties)) {
      assertDshJsonSchema(v, `${path}.properties.${k}`)
    }
  }
  if (node.items) assertDshJsonSchema(node.items, `${path}.items`)
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((child, i) => assertDshJsonSchema(child, `${path}.oneOf[${i}]`))
  }
}

function createFakeDshHost({ withConnection = true, profileDir, llmHandler } = {}) {
  const services = new Map()
  const listeners = new Map()
  const tools = new Map()
  const commands = new Map()
  const promptSections = new Map()
  const routes = new Map()
  const cleanups = []

  services.set('profileContext', { dir: profileDir })
  services.set('sessions', {})
  services.set('agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
  })
  services.set('llm', {
    async *stream(opts) {
      const reply = llmHandler ? await llmHandler(opts) : '{"operations":[]}'
      yield { type: 'text-delta', text: reply }
      yield { type: 'block-end', block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  services.set('tools', {
    register(def) {
      assert.equal(def.host, 'independent')
      assertDshJsonSchema(def.parameters, `${def.name}.parameters`)
      assert.ok(def.output && typeof def.output.render === 'function')
      assertDshJsonSchema(def.output.schema, `${def.name}.output.schema`)
      assert.equal(def.output.schema.type, 'object')
      tools.set(def.name, def)
      return () => tools.delete(def.name)
    },
  })
  services.set('commands', {
    register(def) {
      assert.ok(def.name && def.description && typeof def.handler === 'function')
      commands.set(def.name, def)
      return () => commands.delete(def.name)
    },
  })
  services.set('systemPrompt', {
    section(def) {
      promptSections.set(def.name, def)
      return () => promptSections.delete(def.name)
    },
  })

  if (withConnection) {
    services.set('connection', {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    })
  }

  function addListener(ev, fn, opts) {
    const arr = listeners.get(ev) ?? []
    if (opts?.prepend) arr.unshift(fn)
    else arr.push(fn)
    listeners.set(ev, arr)
    return () => {
      const idx = arr.indexOf(fn)
      if (idx >= 0) arr.splice(idx, 1)
    }
  }

  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    get(key) {
      return services.get(key)
    },
    provide(key, value) {
      services.set(key, value)
      cleanups.push(() => services.delete(key))
    },
    effect(fn) {
      const undo = fn()
      if (typeof undo === 'function') cleanups.push(undo)
      return () => undo?.()
    },
    on: addListener,
    inject(deps, cb) {
      if (deps.every((d) => services.has(d))) {
        const subCtx = Object.create(ctx)
        for (const d of deps) subCtx[d] = services.get(d)
        cb(subCtx)
      }
    },
  }

  return {
    ctx,
    services,
    tools,
    commands,
    promptSections,
    routes,
    emitSessionEvent(session, event) {
      for (const fn of listeners.get('session/event') ?? []) {
        fn(session, event)
      }
    },
    async runPreStep(payload, baseMessages) {
      const fns = listeners.get('agent/pre-step') ?? []
      let idx = 0
      const next = async () => {
        if (idx < fns.length) {
          const fn = fns[idx++]
          return fn(payload, next)
        }
        return { kind: 'enter', messages: baseMessages }
      }
      return next()
    },
    async emitTurnStopping(payload) {
      for (const fn of listeners.get('agent/turn-stopping') ?? []) {
        await fn(payload)
      }
    },
    dispose() {
      while (cleanups.length) {
        cleanups.pop()()
      }
    },
  }
}

let tempDir
let host

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dk-mem-native-test-'))
})

afterEach(() => {
  host?.dispose()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('native DSH runtime integration', () => {
  it('defaults to pure memoryEngine provider with zero hooks or tools attached to ordinary DSH', async () => {
    assert.equal(pluginName, 'dk-dsh-mem')
    assert.deepEqual(inject, [])

    host = createFakeDshHost({ withConnection: true, profileDir: tempDir })
    apply(host.ctx, {})

    const engine = host.services.get('memoryEngine')
    assert.ok(engine)
    assert.equal(engine.protocol, 'dsh-memory-engine/v1')
    assert.equal(engine.engineId, 'dk-dsh-mem')
    assert.equal(typeof engine.createHost, 'function')
    assert.equal(host.services.get('dkMemory'), undefined)
    assert.equal(host.tools.size, 0)
    assert.equal(host.commands.size, 0)
    assert.equal(host.promptSections.size, 0)
    assert.equal(host.routes.size, 0)

    const d = await host.runPreStep(
      { agent: { id: 'plain', session: { id: 'plain-1', header: {} } }, turn: 1, step: 1 },
      [{ id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    )
    assert.equal(d.messages.length, 1)
  })

  it('activates cleanly without connection (standaloneDsh headless mode) and validates tool schemas', async () => {
    assert.equal(pluginName, 'dk-dsh-mem')
    assert.deepEqual(inject, [])

    host = createFakeDshHost({ withConnection: false, profileDir: tempDir })
    apply(host.ctx, { standaloneDsh: true, extractDebounceMs: 0, awaitExtractOnTurnStop: true })

    const api = host.services.get('dkMemory')
    assert.ok(api)
    assert.deepEqual(api.status().capabilities, {
      service: true,
      tools: true,
      commands: true,
      systemPrompt: true,
      httpApi: false,
    })
    assert.deepEqual(
      [...host.tools.keys()].sort(),
      ['history_search', 'memory_delete', 'memory_list', 'memory_read', 'memory_write'],
    )
    assert.deepEqual([...host.commands.keys()].sort(), ['dream', 'memory', 'recall'])
    assert.ok(host.promptSections.has('dk-dsh-mem:guidance'))
    assert.equal(host.routes.size, 0)
  })

  it('archives real user events, ignores subagents/injected snapshots, re-injects post-compaction, deduplicates tool writes, and serves recall + HTTP API', async () => {
    const llmCalls = []
    let seqCounter = 1
    const workspaceDir = join(tempDir, 'workspace-repo')

    host = createFakeDshHost({
      withConnection: true,
      profileDir: tempDir,
      llmHandler: async ({ system, messages }) => {
        llmCalls.push({ system, prompt: messages[0]?.content?.[0]?.text || '' })
        if (system.startsWith('Memory retrieval selector')) {
          return JSON.stringify({ selected_memories: ['feedback_style.md'] })
        }
        if (system.startsWith('Search keyword extractor')) {
          return JSON.stringify({ queries: ['X-UNIQUE-TOKEN-77'] })
        }
        if (system.startsWith('Memory extractor')) {
          return JSON.stringify({
            operations: [
              {
                action: 'upsert',
                file: 'project_extracted.md',
                name: 'Extracted Turn 4 Fact',
                type: 'project',
                description: 'Auto-extracted from turn 4',
                content: 'Backend uses Fastify on port 3001.',
              },
            ],
          })
        }
        if (system.startsWith('Auto-Dream consolidator')) {
          return JSON.stringify({
            operations: [],
            summary: 'Verified memories are clean.',
          })
        }
        return '{"operations":[]}'
      },
    })

    apply(host.ctx, { standaloneDsh: true, extractDebounceMs: 0, awaitExtractOnTurnStop: true })
    const api = host.services.get('dkMemory')
    const mainSession = {
      id: 'sess-main-1',
      header: { cwd: workspaceDir, origin: 'user' },
      surface: { replaceGeneration: 0 },
    }
    const agent = { id: 'agent-1', session: mainSession }
    const subSession = {
      id: 'sess-sub-1',
      header: { cwd: workspaceDir, origin: 'subagent' },
      surface: { replaceGeneration: 0 },
    }
    const subAgent = { id: 'agent-sub', session: subSession }

    // Seed initial memory so MEMORY.md is ready before Turn 1
    const scope = api.resolveScope({ session: mainSession })
    await api.writeMemory(scope.scopeKey, {
      file: 'feedback_style.md',
      name: 'Reply Style',
      type: 'feedback',
      description: 'Concise bullets first',
      content: 'Use concise bullet points in technical answers.',
    })

    // Subagent events are ignored completely
    host.emitSessionEvent(subSession, {
      seq: 1,
      type: 'user/message',
      time: 1000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SUBAGENT_NOISE_999' }] },
    })

    // Real Turn 1 user prompt + injected time-context reminder
    const t1UserMsg = {
      id: 'u1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Remember secret build token X-UNIQUE-TOKEN-77 and explain our style' }],
    }
    const injectedTimeMsg = {
      id: 'tc1',
      role: 'user',
      source: { kind: 'time-context' },
      content: [{ type: 'text', text: '<system-reminder>Now 12:00</system-reminder>' }],
    }
    host.emitSessionEvent(mainSession, { seq: seqCounter++, type: 'user/message', time: 2000, data: t1UserMsg })
    host.emitSessionEvent(mainSession, { seq: seqCounter++, type: 'user/message', time: 2001, data: injectedTimeMsg })

    // Subagent pre-step gets no injection
    const subStep = await host.runPreStep({ agent: subAgent, turn: 1, step: 1, signal: new AbortController().signal }, [t1UserMsg])
    assert.equal(subStep.messages.length, 1)

    // Turn 1 pre-step injects MEMORY.md + selected feedback_style.md
    const d1 = await host.runPreStep({ agent, turn: 1, step: 1, signal: new AbortController().signal }, [t1UserMsg])
    assert.equal(d1.messages.length, 2)
    assert.equal(d1.messages[1].source.kind, 'dk-dsh-mem')
    const reminder1 = d1.messages[1].content[0].text
    assert.match(reminder1, /Auto-memory index/)
    assert.match(reminder1, /Reply Style/)

    // Turn 1 assistant + internal tool_result (memory_read should NOT be archived)
    host.emitSessionEvent(mainSession, {
      seq: seqCounter++,
      type: 'assistant/message',
      time: 2002,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Noted X-UNIQUE-TOKEN-77.' }] } },
    })
    host.emitSessionEvent(mainSession, {
      seq: seqCounter++,
      type: 'tool/result',
      time: 2003,
      data: { message: { role: 'tool', toolName: 'memory_read', content: [{ type: 'text', text: 'INTERNAL_TOOL_JSON' }] } },
    })

    // Turn 2: replaceGeneration unchanged -> neither MEMORY.md nor feedback_style.md duplicated
    const t2UserMsg = {
      id: 'u2',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Quick follow-up' }],
    }
    host.emitSessionEvent(mainSession, { seq: seqCounter++, type: 'user/message', time: 3000, data: t2UserMsg })
    const d2 = await host.runPreStep({ agent, turn: 2, step: 1, signal: new AbortController().signal }, [t2UserMsg])
    assert.equal(d2.messages.length, 1)

    // Compaction shadows seq 1..4, advances replaceGeneration to 1
    const shadowEnd = seqCounter - 1
    host.emitSessionEvent(mainSession, { seq: seqCounter++, type: 'compaction/start', time: 4000, data: { compactionId: 'c1' } })
    host.emitSessionEvent(mainSession, {
      seq: seqCounter++,
      type: 'compaction/summary',
      time: 4001,
      data: {
        compactionId: 'c1',
        shadowedRange: { start: 1, end: shadowEnd },
        summary: 'User introduced build token and style checks.',
      },
    })
    mainSession.surface.replaceGeneration = 1

    // Turn 3: user calls memory_write tool during turn, AND we verify post-compaction re-injection + Stage B recall!
    const t3UserMsg = {
      id: 'u3',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '之前聊过的那个构建凭证是什么，另外请帮我保存新的部署约束' }],
    }
    host.emitSessionEvent(mainSession, { seq: seqCounter++, type: 'user/message', time: 5000, data: t3UserMsg })
    const d3 = await host.runPreStep({ agent, turn: 3, step: 1, signal: new AbortController().signal }, [t3UserMsg])
    assert.equal(d3.messages.length, 2)
    const reminder3 = d3.messages[1].content[0].text
    assert.match(reminder3, /Auto-memory index/) // Re-injected because replaceGeneration incremented!
    assert.match(reminder3, /X-UNIQUE-TOKEN-77/) // Pulled automatically from compacted history via Stage B expansion!

    // Agent calls memory_write tool during Turn 3 -> sets manualWriteTurns dedup
    const writeRes = await host.tools.get('memory_write').execute(
      {
        file: 'project_deploy_rule.md',
        name: 'Deploy Rule',
        type: 'project',
        description: 'Zero-downtime deploy constraint',
        content: 'Always run canary before full rollout.',
      },
      { agent },
    )
    assert.equal(writeRes.saved, true)

    const extractCallsBeforeTurn3End = llmCalls.filter((c) => c.system.startsWith('Memory extractor')).length
    await host.emitTurnStopping({ agent, turn: 3 })
    const extractCallsAfterTurn3End = llmCalls.filter((c) => c.system.startsWith('Memory extractor')).length
    // Tool-write dedup skipped redundant background extractMemories!
    assert.equal(extractCallsAfterTurn3End, extractCallsBeforeTurn3End)

    // Turn 4 without memory_write -> turn-stopping runs extractMemories!
    const t4UserMsg = {
      id: 'u4',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'We switched backend to Fastify 3001.' }],
    }
    host.emitSessionEvent(mainSession, { seq: seqCounter++, type: 'user/message', time: 6000, data: t4UserMsg })
    await host.runPreStep({ agent, turn: 4, step: 1, signal: new AbortController().signal }, [t4UserMsg])
    await host.emitTurnStopping({ agent, turn: 4 })
    const extractCallsAfterTurn4 = llmCalls.filter((c) => c.system.startsWith('Memory extractor')).length
    assert.equal(extractCallsAfterTurn4, extractCallsBeforeTurn3End + 1)

    // Native tools: memory_list, memory_read, history_search, memory_delete
    const listed = await host.tools.get('memory_list').execute({}, { agent })
    assert.ok(listed.memories.some((m) => m.file === 'project_extracted.md'))

    const hSearch = await host.tools.get('history_search').execute({ query: 'X-UNIQUE-TOKEN-77' }, { agent })
    assert.ok(hSearch.count >= 1)

    const hAround = await host.tools.get('history_search').execute({ around_seq: 1, radius: 2 }, { agent })
    assert.ok(hAround.count >= 2)

    // Verify subagent noise and internal tool results never entered history
    const subLeak = await host.tools.get('history_search').execute({ query: 'SUBAGENT_NOISE_999' }, { agent })
    assert.equal(subLeak.count, 0)
    const internalLeak = await host.tools.get('history_search').execute({ query: 'INTERNAL_TOOL_JSON', include_tools: true }, { agent })
    assert.equal(internalLeak.count, 0)

    // Slash commands: /memory list, /recall, /dream force
    const memListCmd = await host.commands.get('memory').handler({ agent, rawInput: 'list' })
    assert.equal(memListCmd.kind, 'success')
    assert.match(memListCmd.text, /project_deploy_rule\.md/)

    const recallCmd = await host.commands.get('recall').handler({ agent, rawInput: 'X-UNIQUE-TOKEN-77' })
    assert.equal(recallCmd.kind, 'success')
    assert.match(recallCmd.text, /X-UNIQUE-TOKEN-77/)

    const dreamCmd = await host.commands.get('dream').handler({ agent, rawInput: 'force' })
    assert.equal(dreamCmd.kind, 'success')
    assert.match(dreamCmd.text, /Auto-Dream complete/)

    const rbCmd = await host.commands.get('memory').handler({ agent, rawInput: 'rollback' })
    assert.equal(rbCmd.kind, 'success')
    assert.match(rbCmd.text, /Restored Dream backup/)

    // Optional HTTP routes: cross-origin rejected, owner POST/GET succeed
    const statusRoute = host.routes.get('/api/dk-dsh-mem/status')
    const statusResp = await statusRoute.fetch(new Request('http://127.0.0.1:8080/api/dk-dsh-mem/status', {
      method: 'GET',
      headers: { host: '127.0.0.1:8080' },
    }))
    assert.equal(statusResp.status, 200)
    const statusJson = await statusResp.json()
    assert.equal(statusJson.capabilities.httpApi, true)

    const memRoute = host.routes.get('/api/dk-dsh-mem/memory')
    const crossOriginResp = await memRoute.fetch(new Request('http://127.0.0.1:8080/api/dk-dsh-mem/memory', {
      method: 'POST',
      headers: { host: '127.0.0.1:8080', origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'scopes' }),
    }))
    assert.equal(crossOriginResp.status, 403)

    const botWriteResp = await memRoute.fetch(new Request('http://127.0.0.1:8080/api/dk-dsh-mem/memory', {
      method: 'POST',
      headers: { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080', 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'write',
        scopeId: 'bot:main-bot',
        name: 'Bot Persona Rule',
        type: 'feedback',
        description: 'Direct scope API test',
        content: 'Respond concisely.',
      }),
    }))
    assert.equal(botWriteResp.status, 200)
    const botWriteJson = await botWriteResp.json()
    assert.equal(botWriteJson.scopeKey, 'bot__main-bot')

    const histRoute = host.routes.get('/api/dk-dsh-mem/history')
    const histStatsResp = await histRoute.fetch(new Request('http://127.0.0.1:8080/api/dk-dsh-mem/history', {
      method: 'POST',
      headers: { host: '127.0.0.1:8080', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stats', cwd: workspaceDir }),
    }))
    const histStatsJson = await histStatsResp.json()
    assert.equal(histStatsJson.ok, true)
    assert.ok(histStatsJson.stats.events >= 4)
    assert.equal(histStatsJson.stats.compactions, 1)
  })
})
