/**
 * dk-dsh-mem — Pluggable headless Claude Code-style Auto-Memory & Auto-Dream
 * engine implementing `dsh-memory-engine/v1`.
 *
 * By default provides Cordis service `memoryEngine` with zero hooks into
 * ordinary DSH chats; standalone DSH mode runs only when `standaloneDsh: true`.
 */
import { MEMORY_ENGINE_MAJOR, MEMORY_ENGINE_PROTOCOL } from './src/contract.js'
import { attachDshIntegration } from './src/dsh-integration.js'
import { registerHttpApi } from './src/http-api.js'
import { createHost, createMemoryService } from './src/service.js'

export const name = 'dk-dsh-mem'
export const inject = []

const ENGINE_VERSION = '0.0.1'

export function createMemoryEngine(defaults = {}) {
  return Object.freeze({
    protocol: MEMORY_ENGINE_PROTOCOL,
    major: MEMORY_ENGINE_MAJOR,
    engineId: 'dk-dsh-mem',
    version: ENGINE_VERSION,
    capabilities: Object.freeze({
      multiScope: true,
      customStorageDir: true,
      externalHistory: true,
      pinnedHardLock: true,
      autoDream: true,
      backupRollback: true,
    }),
    createHost(adapter) {
      return createHost({ ...defaults, ...adapter })
    },
  })
}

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
