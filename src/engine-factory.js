/**
 * Shared `dsh-memory-engine/v1` engine factory used by both the DSH Cordis
 * plugin entry (`index.js`) and the standalone Bots entry (`bots.js`).
 *
 * This module is part of the Bots runtime dependency graph: keep it free of
 * DSH imports, Cordis hooks, and side effects at import time.
 */
import { MEMORY_ENGINE_MAJOR, MEMORY_ENGINE_PROTOCOL } from './contract.js'
import { createHost } from './service.js'

export const ENGINE_ID = 'dk-dsh-mem'
export const ENGINE_VERSION = '0.0.2'

export function createMemoryEngine(defaults = {}) {
  return Object.freeze({
    protocol: MEMORY_ENGINE_PROTOCOL,
    major: MEMORY_ENGINE_MAJOR,
    engineId: ENGINE_ID,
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
