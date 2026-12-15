#!/usr/bin/env node
/**
 * Isolated real DSH (0.3.0-rc.2) probe verifying dk-dsh-mem across BOTH `headless` and `web`
 * templates using a fresh temporary DSH_HOME deleted on exit (never touches ~/.dsh).
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const tmpHome = mkdtempSync(join(tmpdir(), 'dk-dsh-mem-probe-'))
const env = { ...process.env, DSH_HOME: tmpHome }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sliceConfigBlock(yamlText, entryId) {
  const marker = `- id: ${entryId}\n`
  const start = yamlText.indexOf(marker)
  if (start < 0) return ''
  const after = yamlText.slice(start + marker.length)
  const nextTopLevel = after.search(/\n- id: /m)
  return nextTopLevel < 0
    ? yamlText.slice(start)
    : yamlText.slice(start, start + marker.length + nextTopLevel)
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    await delay(100)
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
  }
}

async function main() {
  let child
  try {
    console.log(`[1/4] Testing 'headless' template composition & installation in ${tmpHome}...`)
    execFileSync(
      'dsh',
      ['--profile', 'probe-headless', '--from-default-profile', 'headless', '--dump-config'],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    execFileSync('dsh', ['plugin', '--profile', 'probe-headless', 'add', repoRoot], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const headlessDump = execFileSync(
      'dsh',
      ['--profile', 'probe-headless', '--dump-config'],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    assert.ok(headlessDump.includes('id: dk-dsh-mem'), 'dk-dsh-mem missing from headless config')
    assert.ok(
      headlessDump.includes('@deepseek-ai/dsh-agent-loop'),
      'headless agent-loop must remain intact',
    )
    // Verify headless profile CLI boots cleanly with dk-dsh-mem mounted
    execFileSync('dsh', ['--profile', 'probe-headless', '--help'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    console.log("[2/4] Initializing & installing dk-dsh-mem into isolated 'probe-web' profile...")
    execFileSync(
      'dsh',
      ['--profile', 'probe-web', '--from-default-profile', 'web', '--dump-config'],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const addOut = execFileSync('dsh', ['plugin', '--profile', 'probe-web', 'add', repoRoot], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    console.log(addOut.trim().split('\n').slice(-4).join('\n'))

    const webDump = execFileSync('dsh', ['--profile', 'probe-web', '--dump-config'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    assert.ok(webDump.includes('id: dk-dsh-mem'), 'dk-dsh-mem missing from web config')
    assert.ok(
      sliceConfigBlock(webDump, 'preset-standard').includes('@deepseek-ai/dsh-compaction-basic'),
      'web preset-standard must stay intact',
    )

    console.log('[3/4] Booting isolated dsh web server and inspecting plugin activation logs...')
    child = spawn('dsh', ['--profile', 'probe-web', '--no-open', '--port', '0'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let logs = ''
    let webUrl = null
    const collect = (chunk) => {
      const text = chunk.toString('utf8')
      logs += text
      const match = text.match(/https?:\/\/127\.0\.0\.1:\d+[^\s'"]*/)
      if (match && !webUrl) webUrl = match[0]
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)

    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`dsh exited prematurely (${child.exitCode}):\n${logs}`)
      }
      if (webUrl) break
      await delay(150)
    }
    if (!webUrl) {
      throw new Error(`Timed out waiting for DSH web server URL\nLogs:\n${logs}`)
    }
    // Give async Cordis inject callbacks a brief beat to settle
    await delay(500)

    console.log('[4/4] Verifying native capabilities & headless HTTP API on live DSH...')
    const origin = new URL(webUrl).origin
    const rootResp = await fetch(webUrl, { redirect: 'manual' })
    const setCookie = rootResp.headers.get('set-cookie')
    assert.ok(setCookie, 'Missing owner authentication cookie from DSH web server')
    const cookiePair = setCookie.split(';')[0]

    const statusResp = await fetch(`${origin}/api/dk-dsh-mem/status`, {
      headers: { cookie: cookiePair },
    })
    assert.equal(statusResp.status, 200, `Expected 200 from /api/dk-dsh-mem/status, got ${statusResp.status}\nLogs:\n${logs}`)
    const statusJson = await statusResp.json()
    assert.equal(statusJson.ok, true)
    assert.deepEqual(statusJson.capabilities, {
      service: true,
      tools: true,
      commands: true,
      systemPrompt: true,
      httpApi: true,
    })

    const postMem = async (body, extraHeaders = {}) =>
      fetch(`${origin}/api/dk-dsh-mem/memory`, {
        method: 'POST',
        headers: {
          cookie: cookiePair,
          origin,
          'content-type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      })

    // Cross-origin rejection check
    const crossResp = await postMem({ action: 'scopes' }, { origin: 'https://evil.example' })
    assert.equal(crossResp.status, 403)

    // Write / list / read / delete cycle via HTTP API
    const wResp = await postMem({
      action: 'write',
      scopeId: 'probe-scope',
      file: 'project_probe_check.md',
      name: 'Probe Check',
      type: 'project',
      description: 'Verified on real DSH 0.3.0-rc.2',
      content: 'Probe write verified successfully.',
    })
    assert.equal(wResp.status, 200)
    const wJson = await wResp.json()
    assert.equal(wJson.ok, true)
    assert.equal(wJson.memory.file, 'project_probe_check.md')

    const lResp = await postMem({ action: 'list', scopeId: 'probe-scope' })
    const lJson = await lResp.json()
    assert.equal(lJson.ok, true)
    assert.equal(lJson.memories.length, 1)
    assert.match(lJson.index.content, /Probe Check/)

    const rResp = await postMem({ action: 'read', scopeId: 'probe-scope', file: 'project_probe_check.md' })
    const rJson = await rResp.json()
    assert.equal(rJson.found, true)
    assert.match(rJson.memory.content, /Probe write verified/)

    const hResp = await fetch(`${origin}/api/dk-dsh-mem/history`, {
      method: 'POST',
      headers: { cookie: cookiePair, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stats', scopeId: 'probe-scope' }),
    })
    assert.equal(hResp.status, 200)
    const hJson = await hResp.json()
    assert.equal(hJson.ok, true)

    const dResp = await postMem({ action: 'delete', scopeId: 'probe-scope', file: 'project_probe_check.md' })
    const dJson = await dResp.json()
    assert.equal(dJson.deleted, true)

    // Confirm no plugin error appeared in DSH server logs
    assert.equal(
      /dk-dsh-mem.*(?:error|throw|TypeError|JsonSchemaError|failed)/i.test(logs),
      false,
      `Unexpected plugin error in DSH logs:\n${logs}`,
    )

    console.log('PROBE_OK', JSON.stringify({
      webUrl: origin,
      capabilities: statusJson.capabilities,
      headlessComposed: true,
    }))
  } finally {
    await stopChild(child)
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

await main()
