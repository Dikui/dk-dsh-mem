/**
 * dk-dsh-mem — standalone entry for Bots and other non-DSH hosts.
 *
 * Exports only the shared `dsh-memory-engine/v1` factory. This entry registers
 * no Cordis plugin, hooks, slash commands, tools, or HTTP routes; DSH hosts
 * use `index.js` instead. Every runtime dependency of this file is listed in
 * `bots-memory.json`.
 */
import { createMemoryEngine } from './src/engine-factory.js'

export { createMemoryEngine }
