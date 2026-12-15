import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  ENTRY_FILE,
  MANIFEST_FILE,
  MANIFEST_PROTOCOL,
  REPO_ROOT,
  buildBotsManifest,
  extractImportSpecifiers,
  renderBotsManifest,
} from '../scripts/generate-bots-manifest.mjs'
import { isMemoryEngineV1 } from '../src/contract.js'

const EXPECTED_RUNTIME_FILES = [
  'bots.js',
  'src/contract.js',
  'src/engine-factory.js',
  'src/history-store.js',
  'src/memory-engine.js',
  'src/memory-store.js',
  'src/scope.js',
  'src/service.js',
]

let tempDir

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dk-mem-bots-test-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function readManifest() {
  const raw = readFileSync(join(REPO_ROOT, MANIFEST_FILE), 'utf8')
  return { raw, manifest: JSON.parse(raw) }
}

describe('standalone Bots entry (bots.js) and install manifest (bots-memory.json)', () => {
  it('commits an exact, deterministic, hash-complete manifest of the whole runtime graph', () => {
    const { raw, manifest } = readManifest()
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))

    assert.deepEqual(Object.keys(manifest), ['protocol', 'id', 'version', 'entry', 'files'])
    assert.equal(manifest.protocol, 'dsh-memory-engine/v1')
    assert.equal(manifest.protocol, MANIFEST_PROTOCOL)
    assert.equal(manifest.id, 'dk-dsh-mem')
    assert.equal(manifest.id, pkg.name)
    assert.equal(manifest.version, pkg.version)
    assert.equal(manifest.entry, 'bots.js')
    assert.equal(manifest.entry, ENTRY_FILE)

    // Deterministic regeneration: same bytes, sorted keys, trailing newline.
    const rebuilt = buildBotsManifest()
    assert.deepEqual(manifest, rebuilt)
    assert.equal(raw, renderBotsManifest(manifest))
    assert.equal(raw, renderBotsManifest(buildBotsManifest()))
    assert.ok(raw.endsWith('\n'))

    const paths = Object.keys(manifest.files)
    assert.deepEqual(paths, [...paths].sort())
    assert.deepEqual(paths, EXPECTED_RUNTIME_FILES)

    // Every listed file exists with the recorded lowercase SHA-256.
    for (const rel of paths) {
      const digest = manifest.files[rel]
      assert.match(digest, /^[0-9a-f]{64}$/, `lowercase sha256 for ${rel}`)
      assert.equal(digest, sha256(join(REPO_ROOT, rel)), `hash mismatch for ${rel}`)
    }

    // Every relative import of every listed file resolves to another listed file,
    // and no unlisted JS module is reachable from the entry.
    const reachable = new Set([manifest.entry])
    const pending = [manifest.entry]
    while (pending.length > 0) {
      const rel = pending.pop()
      const source = readFileSync(join(REPO_ROOT, rel), 'utf8')
      for (const specifier of extractImportSpecifiers(source)) {
        if (specifier.startsWith('node:')) continue
        assert.ok(specifier.startsWith('./') || specifier.startsWith('../'), `${rel}: unexpected import ${specifier}`)
        const dep = join(dirname(rel), specifier).split('\\').join('/')
        assert.ok(dep in manifest.files, `${rel}: missing runtime dependency ${dep} from manifest`)
        if (!reachable.has(dep)) {
          reachable.add(dep)
          pending.push(dep)
        }
      }
    }
    assert.deepEqual([...reachable].sort(), paths)

    // DSH-only modules are not part of the Bots runtime dependency graph.
    for (const dshOnly of ['index.js', 'src/dsh-integration.js', 'src/http-api.js']) {
      assert.equal(dshOnly in manifest.files, false, `${dshOnly} must not be listed`)
    }

    // The shipped package includes the entry and manifest.
    assert.ok(pkg.files.includes('bots.js'))
    assert.ok(pkg.files.includes('bots-memory.json'))

    // The regeneration/check CLI succeeds against the committed manifest.
    const check = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/generate-bots-manifest.mjs'), '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(check.status, 0, check.stderr)
  })

  it('uses only ESM syntax, relative imports, and Node builtins in every runtime file', () => {
    const { manifest } = readManifest()
    for (const rel of Object.keys(manifest.files)) {
      const source = readFileSync(join(REPO_ROOT, rel), 'utf8')
      for (const specifier of extractImportSpecifiers(source)) {
        if (isBuiltin(specifier)) {
          assert.ok(specifier.startsWith('node:'), `${rel}: builtin import should use node: prefix: ${specifier}`)
          continue
        }
        assert.ok(
          specifier.startsWith('./') || specifier.startsWith('../'),
          `${rel}: non-relative, non-builtin import ${specifier}`,
        )
      }
      assert.doesNotMatch(source, /\brequire\s*\(/, `${rel}: CommonJS require is not allowed`)
      assert.doesNotMatch(source, /\bmodule\.exports\b/, `${rel}: CommonJS exports are not allowed`)
    }
  })

  it('exports only createMemoryEngine without DSH hooks and runs a self-contained host round-trip', async () => {
    const { manifest } = readManifest()

    // Materialize ONLY the manifest-listed files in a clean host package.
    const isolatedRoot = join(tempDir, 'host-package')
    for (const rel of Object.keys(manifest.files)) {
      const destination = join(isolatedRoot, rel)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, readFileSync(join(REPO_ROOT, rel)))
    }
    writeFileSync(join(isolatedRoot, 'package.json'), JSON.stringify({ type: 'module' }))
    assert.equal(existsSync(join(isolatedRoot, 'index.js')), false)
    assert.equal(existsSync(join(isolatedRoot, 'src/dsh-integration.js')), false)

    const entryUrl = `${pathToFileURL(join(isolatedRoot, manifest.entry)).href}?t=${Date.now()}`
    const namespace = await import(entryUrl)

    // Exact public surface: no Cordis apply/name/inject, no hooks, no default plugin export.
    assert.deepEqual(Object.keys(namespace), ['createMemoryEngine'])
    assert.equal('apply' in namespace, false)
    assert.equal('name' in namespace, false)
    assert.equal('inject' in namespace, false)

    const engine = namespace.createMemoryEngine()
    assert.equal(engine.protocol, manifest.protocol)
    assert.equal(engine.engineId, manifest.id)
    assert.equal(engine.version, manifest.version)
    assert.equal(engine.major, 1)
    assert.equal(isMemoryEngineV1(engine), true)

    // Host round-trip using only the factory from the Bots entry.
    const scope = {
      scopeKey: 'bot:b1',
      label: 'Bot One',
      kind: 'bot',
      storageDir: join(tempDir, 'bot-storage'),
    }
    const host = engine.createHost({
      hostId: 'dk-dsh-bots',
      dataDir: join(tempDir, 'data'),
      autoDreamEnabled: false,
      resolveContext: () => ({ writeScope: scope, readScopes: [scope] }),
      complete: async () => ({ reply: '{"selected_memories":[]}' }),
    })
    try {
      const written = await host.write(scope, {
        name: 'Bot Fact',
        type: 'project',
        description: 'Facts persisted by the standalone Bots engine',
        content: 'The bot runtime listens on port 4000.',
      })
      assert.equal(written.file, 'project_bot_fact.md')

      const listed = await host.list(scope)
      assert.ok(listed.memories.some((m) => m.file === written.file))

      const read = host.read(scope, written.file)
      assert.equal(read.content, 'The bot runtime listens on port 4000.')
      assert.equal(existsSync(join(scope.storageDir, 'MEMORY.md')), true)
      assert.match(readFileSync(join(scope.storageDir, 'MEMORY.md'), 'utf8'), /Bot Fact/)
    } finally {
      host.dispose()
    }
  })
})
