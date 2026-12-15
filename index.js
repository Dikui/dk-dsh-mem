/**
 * dk-dsh-mem — Pluggable headless Claude Code-style Auto-Memory & Auto-Dream
 * engine implementing `dsh-memory-engine/v1`.
 *
 * By default provides Cordis service `memoryEngine` with zero hooks into
 * ordinary DSH chats; standalone DSH mode runs only when `standaloneDsh: true`.
 * Non-DSH hosts (such as dk-dsh-bots) should load the standalone `bots.js`
 * entry instead; it shares `createMemoryEngine` without any DSH hooks.
 */
import { createMemoryEngine } from './src/engine-factory.js'
import { attachDshIntegration } from './src/dsh-integration.js'
import { registerHttpApi } from './src/http-api.js'
import { createMemoryService } from './src/service.js'

export const name = 'dk-dsh-mem'
export const inject = []

export { createMemoryEngine }

export function apply(ctx, config = {}) {
  if (typeof ctx?.provide === 'function') {
    ctx.provide('memoryEngine', createMemoryEngine(config))
  }

  if (config?.standaloneDsh === true) {
    const service = createMemoryService(ctx, config)
    attachDshIntegration(ctx, service, config)
    registerHttpApi(ctx, service)
    if (typeof ctx?.provide === 'function') {
      ctx.provide('dkMemory', service)
    }
    ctx?.effect?.(() => () => service.dispose(), `${name}:dispose`)
  }
}
