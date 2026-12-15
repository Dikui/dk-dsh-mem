/**
 * Standard Cordis service contract between a DSH host (such as dk-dsh-bots)
 * and a pluggable memory engine (such as dk-dsh-mem).
 *
 * Protocol: dsh-memory-engine/v1
 */

export const MEMORY_ENGINE_PROTOCOL = 'dsh-memory-engine/v1'
export const MEMORY_ENGINE_MAJOR = 1

export const REQUIRED_HISTORY_METHODS = Object.freeze([
  'getConversationTurnsSince',
  'getRecentScopeEvents',
  'getCompactionsSince',
  'getActivitySince',
  'searchHistory',
  'getEventsAround',
  'getSessionShadowCutoff',
  'getScopeStats',
  'getSessionMaxEventId',
])

const OPTIONAL_GUARD_FUNCTIONS = Object.freeze([
  'containsSecret',
  'isRecentlyDeleted',
  'onMemoryChanged',
])

function invalidAdapter(message) {
  const err = new Error(message)
  err.code = 'INVALID_HOST_ADAPTER'
  return err
}

/**
 * Type guard checking whether a provided Cordis service implements `dsh-memory-engine/v1`.
 * @param {any} candidate
 * @returns {boolean}
 */
export function isMemoryEngineV1(candidate) {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      candidate.protocol === MEMORY_ENGINE_PROTOCOL &&
      typeof candidate.engineId === 'string' &&
      candidate.engineId.trim() !== '' &&
      typeof candidate.createHost === 'function',
  )
}

/**
 * Validate a host-supplied `MemoryHostAdapter` before binding an engine host handle.
 * Throws an Error with `code: 'INVALID_HOST_ADAPTER'` on contract violations.
 * @param {any} adapter
 */
export function validateHostAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw invalidAdapter('Host adapter must be a plain object')
  }
  if (typeof adapter.hostId !== 'string' || adapter.hostId.trim() === '') {
    throw invalidAdapter('Host adapter requires a non-empty string hostId')
  }
  if (typeof adapter.dataDir !== 'string' || adapter.dataDir.trim() === '') {
    throw invalidAdapter('Host adapter requires a non-empty string dataDir')
  }
  if (typeof adapter.complete !== 'function') {
    throw invalidAdapter('Host adapter requires a complete(request) function')
  }
  if (typeof adapter.resolveContext !== 'function') {
    throw invalidAdapter('Host adapter requires a resolveContext(request) function')
  }

  if (adapter.history !== undefined && adapter.history !== null) {
    if (typeof adapter.history !== 'object' || Array.isArray(adapter.history)) {
      throw invalidAdapter('Host adapter history must be an object when provided')
    }
    for (const method of REQUIRED_HISTORY_METHODS) {
      if (typeof adapter.history[method] !== 'function') {
        throw invalidAdapter(`Host adapter history is missing required method: ${method}`)
      }
    }
  }

  if (adapter.guards !== undefined && adapter.guards !== null) {
    if (typeof adapter.guards !== 'object' || Array.isArray(adapter.guards)) {
      throw invalidAdapter('Host adapter guards must be an object when provided')
    }
    for (const hook of OPTIONAL_GUARD_FUNCTIONS) {
      if (adapter.guards[hook] !== undefined && typeof adapter.guards[hook] !== 'function') {
        throw invalidAdapter(`Host adapter guards.${hook} must be a function when provided`)
      }
    }
  }
}
