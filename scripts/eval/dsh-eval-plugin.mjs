/**
 * Ephemeral DSH Cordis runner plugin for dk-dsh-mem long-horizon evaluation.
 * Mounted via `dsh --profile headless --patch ./scripts/eval/dsh-eval.patch.yml`.
 */
import { runLongHorizonBenchmark } from '../eval-long-horizon.mjs'
import { createDshClient } from './llm-client.mjs'

export const name = 'dk-dsh-mem-eval-runner'
export const inject = ['llm']

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isExplicitNotLoggedIn(err) {
  const msg = String(err?.message || err || '')
  return /not logged in|please log in|please sign in|sign in first|login required/i.test(msg)
}

function flushAndExit(output, code) {
  if (output) {
    process.stdout.write(output, () => {
      process.stderr.write('', () => process.exit(code))
    })
  } else {
    process.stderr.write('', () => process.exit(code))
  }
}

export function apply(ctx) {
  let started = false

  async function runAndExit() {
    let opts = {}
    try {
      opts = process.env.DK_EVAL_RUNNER_OPTS ? JSON.parse(process.env.DK_EVAL_RUNNER_OPTS) : {}
    } catch (err) {
      process.stderr.write(`Invalid DK_EVAL_RUNNER_OPTS: ${err.message}\n`)
      process.exit(1)
      return
    }

    let client
    try {
      client = createDshClient(ctx, {
        provider: opts.provider || 'deepseek-official',
        model: opts.model || 'deepseek-flash',
        responderModel: opts.responderModel,
      })
    } catch (err) {
      process.stderr.write(`Failed to initialize DSH LLM client: ${err.message}\n`)
      process.exit(2)
      return
    }

    // Wait up to 10s in 500ms steps for DSH account/credentials services to initialize
    const deadline = Date.now() + 10_000
    let preflightOk = false
    let lastPreflightErr = null
    while (Date.now() < deadline) {
      try {
        await client.preflight()
        preflightOk = true
        break
      } catch (err) {
        lastPreflightErr = err
        if (isExplicitNotLoggedIn(err)) {
          break
        }
        await sleep(500)
      }
    }

    if (!preflightOk) {
      process.stderr.write(
        `DSH preflight failed for ${client.provider}/${client.model}: ${lastPreflightErr?.message || 'unknown error'}\n`,
      )
      process.exit(2)
      return
    }

    try {
      const { report, markdown, savedPaths } = await runLongHorizonBenchmark({
        mode: 'dsh',
        client,
        provider: client.provider,
        model: client.model,
        responderModel: client.responderModel,
        arms: opts.arms,
        skipE2e: opts.skipE2e,
        concurrency: opts.concurrency,
        outDir: opts.outDir,
        save: opts.save,
        log: (msg) => process.stderr.write(`${msg}\n`),
      })

      if (savedPaths) {
        process.stderr.write(`Saved latest report: ${savedPaths.mdLatest}\n`)
      }
      const outText = opts.json ? JSON.stringify(report, null, 2) + '\n' : markdown + '\n'
      flushAndExit(outText, 0)
    } catch (err) {
      process.stderr.write(`DSH evaluation run failed: ${err?.stack || err?.message || String(err)}\n`)
      flushAndExit('', 1)
    }
  }

  const start = () => {
    if (started) return
    started = true
    process.stderr.write('[dsh-runner] plugin applied, starting preflight...\n')
    void runAndExit()
  }

  // Trigger immediately once injected services (`llm`) are ready rather than waiting
  // on unrelated sandbox/tool entries that stay pending when headless-runner is disabled.
  setImmediate(start)
}
