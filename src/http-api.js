/**
 * Optional owner-only headless HTTP API for dk-dsh-mem (registered only when `connection` exists).
 * Allows future Bot runtimes, UIs, or local scripts to manage memories and query lossless history.
 */

const CLIENT_ERROR_CODES = new Set([
  'INVALID_FILE',
  'INVALID_TYPE',
  'INVALID_MEMORY',
  'SECRET_DETECTED',
  'INVALID_SCOPE_KEY',
  'INVALID_BACKUP_ID',
])

const NOT_FOUND_CODES = new Set(['NO_DREAM_BACKUP', 'BACKUP_NOT_FOUND'])

export function sameOrigin(request) {
  const origin = request.headers.get('origin')
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin') return false
  if (!origin) return true
  try {
    const url = new URL(origin)
    const targetHost = request.headers.get('host') ?? new URL(request.url).host
    return ['http:', 'https:'].includes(url.protocol) && url.host === targetHost
  } catch {
    return false
  }
}

async function readJsonBody(request) {
  try {
    const parsed = await request.json()
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function failure(status, error, code) {
  return Response.json(
    { ok: false, error, ...(code ? { code } : {}) },
    { status },
  )
}

function handleError(err) {
  if (CLIENT_ERROR_CODES.has(err?.code)) {
    return failure(400, err.message, err.code)
  }
  if (NOT_FOUND_CODES.has(err?.code)) {
    return failure(404, err.message, err.code)
  }
  return failure(500, err?.message || 'Internal error')
}

export function registerHttpApi(ctx, service) {
  ctx.inject(['connection'], (subCtx) => {
    service.capabilities.httpApi = true

    const reg = (path, methods, fetch) =>
      subCtx.connection.fetch.register({
        path,
        methods,
        requestBody: 'buffered',
        fetch,
      })

    const disposers = [
      reg('/api/dk-dsh-mem/status', ['GET'], async (request) => {
        if (!sameOrigin(request)) return failure(403, 'Cross-origin request rejected')
        return Response.json({ ok: true, plugin: 'dk-dsh-mem', ...service.status() })
      }),

      reg('/api/dk-dsh-mem/memory', ['POST'], async (request) => {
        if (!sameOrigin(request)) return failure(403, 'Cross-origin request rejected')
        const body = await readJsonBody(request)
        if (!body) return failure(400, 'Invalid JSON body')

        try {
          if (body.action === 'scopes') {
            return Response.json({ ok: true, scopes: service.listScopes() })
          }

          const scope = service.resolveScope({ scopeId: body.scopeId, cwd: body.cwd })

          switch (body.action) {
            case 'list': {
              const listed = await service.listMemories(scope.scopeKey)
              return Response.json({ ok: true, ...listed })
            }
            case 'read': {
              const memory = service.readMemory(scope.scopeKey, body.file)
              return Response.json({
                ok: true,
                scopeKey: scope.scopeKey,
                found: Boolean(memory),
                memory,
              })
            }
            case 'write': {
              const memory = await service.writeMemory(
                scope.scopeKey,
                {
                  file: body.file,
                  name: body.name,
                  description: body.description,
                  type: body.type,
                  content: body.content,
                },
                { label: scope.label, rootPath: scope.rootPath },
              )
              return Response.json({ ok: true, scopeKey: scope.scopeKey, memory })
            }
            case 'delete': {
              const deleted = await service.deleteMemory(scope.scopeKey, body.file, {
                archive: body.archive !== false,
              })
              return Response.json({ ok: true, scopeKey: scope.scopeKey, deleted })
            }
            case 'extract': {
              if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
                return failure(400, 'sessionId is required')
              }
              const result = await service.extractNow(scope.scopeKey, body.sessionId.trim())
              return Response.json({ ok: true, scopeKey: scope.scopeKey, ...result })
            }
            case 'dream': {
              const result = await service.dreamNow(scope.scopeKey, { force: body.force === true })
              return Response.json({ ok: true, scopeKey: scope.scopeKey, ...result })
            }
            case 'rollback': {
              const result = await service.rollback(scope.scopeKey, body.backupId ?? null)
              return Response.json({ ok: true, scopeKey: scope.scopeKey, ...result })
            }
            default:
              return failure(400, `Unsupported memory action: ${String(body.action ?? '')}`)
          }
        } catch (err) {
          return handleError(err)
        }
      }),

      reg('/api/dk-dsh-mem/history', ['POST'], async (request) => {
        if (!sameOrigin(request)) return failure(403, 'Cross-origin request rejected')
        const body = await readJsonBody(request)
        if (!body) return failure(400, 'Invalid JSON body')

        try {
          const scope = service.resolveScope({ scopeId: body.scopeId, cwd: body.cwd })

          switch (body.action) {
            case 'search': {
              const results = service.searchHistory(scope.scopeKey, {
                query: body.query,
                sessionId: body.sessionId ?? null,
                includeTools: body.includeTools === true,
                limit: body.limit ?? 10,
              })
              return Response.json({ ok: true, scopeKey: scope.scopeKey, results })
            }
            case 'around': {
              if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
                return failure(400, 'sessionId is required')
              }
              if (!Number.isFinite(Number(body.seq))) {
                return failure(400, 'seq must be a number')
              }
              const results = service.getHistoryAround(
                scope.scopeKey,
                body.sessionId.trim(),
                Number(body.seq),
                body.radius ?? 3,
              )
              return Response.json({ ok: true, scopeKey: scope.scopeKey, results })
            }
            case 'compactions': {
              const compactions = service.getCompactions(scope.scopeKey, {
                sessionId: body.sessionId ?? null,
                limit: body.limit ?? 10,
              })
              return Response.json({ ok: true, scopeKey: scope.scopeKey, compactions })
            }
            case 'stats': {
              return Response.json({
                ok: true,
                scopeKey: scope.scopeKey,
                stats: service.getScopeStats(scope.scopeKey),
              })
            }
            default:
              return failure(400, `Unsupported history action: ${String(body.action ?? '')}`)
          }
        } catch (err) {
          return handleError(err)
        }
      }),
    ]

    subCtx.effect(() => () => {
      service.capabilities.httpApi = false
      for (const dispose of disposers) dispose()
    }, 'dk-dsh-mem:httpApi')
  })
}
