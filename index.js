/**
 * dsh-kv-guard Host half: observe final conversation requests, compare their
 * structural prompt prefix with the previous request on the same route, and
 * expose bounded, in-memory alerts to the Web client and Host logger.
 */

import { createGuard } from './lib/guard.js'

export const inject = ['llm', 'agents']

const CHANNEL = '/api/kv-guard'

/**
 * Only ordinary agent-loop conversation calls are compared. Auxiliary calls
 * (titles, compaction summaries, hand-built one-shots) opt out through purpose
 * or lack the durable system-prompt-led shape.
 */
function isConversationRequest(options) {
  if (options === null || typeof options !== 'object') return false
  if (typeof options.sessionId !== 'string' || options.sessionId.length === 0) return false
  if (options.purpose !== undefined) return false
  if (typeof options.provider !== 'string' || typeof options.model !== 'string') return false
  if (!Array.isArray(options.messages) || options.messages.length === 0) return false
  const first = options.messages[0]
  return first?.role === 'system' && first?.source?.kind === 'system-prompt'
}

/**
 * Read the adapter family for the exact route. The live LLM service keeps its
 * adapter registrations in `adapters`; this is a guarded, optional peek so a
 * future DSH that hides/removes it simply falls back to the generic prompt
 * model and never prevents the plugin from activating.
 */
function inspectAdapter(ctx, provider) {
  try {
    const adapter = ctx.llm?.adapters?.get?.(provider)?.adapter
    const name = adapter?.constructor?.name
    const kind = name === 'DeepSeekAdapter' ? 'deepseek' : name === 'PiAiAdapter' ? 'pi-ai' : 'unknown'
    return { adapter, kind }
  } catch {
    return { adapter: undefined, kind: 'unknown' }
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function failure(error) {
  return {
    ok: false,
    error: {
      code: 'kv-guard/failed',
      message: errorMessage(error),
      details: {},
    },
  }
}

export function apply(ctx, config) {
  const guard = createGuard(config)
  const lastSeqBySession = new Map()
  const seenWarnings = new Set()

  function noteInspectionFailure(error) {
    const message = errorMessage(error)
    if (seenWarnings.has(message)) return
    seenWarnings.add(message)
    try {
      ctx.logger?.warn(`kv-guard: request inspection skipped: ${message}`)
    } catch {
      // Logging must never interfere with model dispatch.
    }
  }

  ctx.effect(() => () => {
    guard.clear()
    lastSeqBySession.clear()
    seenWarnings.clear()
  }, 'kv-guard: clear in-memory state')

  // Waterfall order matters here: pass through every stream untouched, and
  // contain all inspection errors so the guard cannot break model dispatch.
  ctx.on('llm/stream', (options, next) => {
    if (!isConversationRequest(options)) return next()

    return (async function* observedStream() {
      try {
        const sessionId = options.sessionId
        const agent = ctx.agents.get(sessionId)
        const session = agent?.session

        // Compaction is an intentional cache reset. Inspect only events between
        // this session's successive observations; Session.snapshotEvents takes
        // an exclusive upper bound, so `session.seq` is the current end.
        let sawCompaction = false
        if (session !== undefined) {
          const previousSeq = lastSeqBySession.get(sessionId)
          const currentSeq = session.seq
          if (Number.isSafeInteger(previousSeq) && currentSeq > previousSeq) {
            try {
              const events = session.snapshotEvents(previousSeq, currentSeq)
              sawCompaction = events.some(event => (
                typeof event?.type === 'string' && event.type.startsWith('compaction/')
              ))
            } catch {
              // Missing history is not proof of compaction; keep the guard conservative.
            }
          }
          lastSeqBySession.set(sessionId, currentSeq)
        }

        let modelInfo
        try {
          modelInfo = await ctx.llm.resolveModelInfo(options.provider, options.model, options.signal)
        } catch {
          // Capability resolution is optional for detection; route projection
          // falls back to the generic model and still compares the request.
        }

        const { adapter, kind } = inspectAdapter(ctx, options.provider)
        const alert = guard.inspect(options, {
          modelInfo,
          adapterKind: kind,
          adapter,
          sawCompaction,
        })
        if (alert !== null) {
          ctx.logger?.warn(
            `kv-guard: ${alert.title} (~${alert.lostTokensApprox} tokens at risk; session ${alert.sessionId}; ${alert.provider}/${alert.model}). ${alert.summary}`,
          )
        }
      } catch (error) {
        noteInspectionFailure(error)
      }
      yield* next()
    })()
  })

  // The HTTP carrier is optional: CLI/headless profiles keep the logger path
  // and simply do not mount the Web alert endpoint.
  ctx.inject(['connection'], (scoped) => {
    scoped.effect(() => scoped.connection.fetch.register({
      path: CHANNEL,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (httpRequest) => {
        let body = {}
        try {
          body = await httpRequest.json()
        } catch {
          body = {}
        }
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint : ''
        const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}
        try {
          if (endpoint === 'state') {
            if (typeof payload.sessionId !== 'string' || payload.sessionId.length === 0) {
              throw new Error('sessionId is required')
            }
            return Response.json({ ok: true, value: guard.view(payload.sessionId) })
          }
          if (endpoint === 'dismiss') {
            if (typeof payload.sessionId !== 'string' || payload.sessionId.length === 0) {
              throw new Error('sessionId is required')
            }
            if (!Number.isSafeInteger(payload.id)) throw new Error('numeric alert id is required')
            return Response.json({ ok: true, value: guard.dismiss(payload.sessionId, payload.id) })
          }
          return Response.json({
            ok: false,
            error: {
              code: 'kv-guard/unknown',
              message: `unknown endpoint: ${endpoint}`,
              details: {},
            },
          })
        } catch (error) {
          return Response.json(failure(error))
        }
      },
    }), 'kv-guard: Connection fetch route')
  })
}
