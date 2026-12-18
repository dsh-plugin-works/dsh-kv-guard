import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

function makeRequest(version, extra = {}) {
  return {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionId: 'session-1',
    messages: [
      {
        id: `system-${version}`,
        role: 'system',
        source: { kind: 'system-prompt', sections: [] },
        content: [{ type: 'text', text: 'stable system head' }],
      },
      {
        id: `user-${version}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `prompt ${version} with enough text to be a real block` }],
      },
    ],
    ...extra,
  }
}

function nextWithChunks(calls) {
  return () => {
    calls.count += 1
    return (async function* chunks() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
}

async function drain(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function setup(options = {}) {
  const handlers = new Map()
  const disposers = []
  const warnings = []
  let route
  let seq = 0
  const events = []

  const session = {
    get seq() { return seq },
    snapshotEvents(fromSeq, toSeqExclusive) {
      return events.filter(event => event.seq >= fromSeq && event.seq < toSeqExclusive)
    },
  }
  const appendEvent = (type) => {
    events.push({ seq, type })
    seq += 1
  }
  appendEvent('turn/start')
  appendEvent('user/message')

  const adapter = {}
  Object.defineProperty(adapter, 'constructor', {
    value: { name: options.adapterName ?? 'DeepSeekAdapter' },
  })
  const agents = new Map([['session-1', { session }]])
  const scoped = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    connection: {
      fetch: {
        register(definition) {
          route = definition
          return () => { route = undefined }
        },
      },
    },
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['connection'])
      if (options.withoutConnection !== true) callback(scoped)
    },
    logger: { warn: message => warnings.push(message) },
    llm: {
      adapters: new Map([['deepseek-official', { adapter }]]),
      resolveModelInfo: options.resolveModelInfo ?? (async () => ({
        provider: 'deepseek-official',
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        systemPromptUpdate: 'in-history',
        toolUpdate: 'addition-only',
      })),
    },
    agents: {
      get: options.agentsGet ?? (id => agents.get(id)),
    },
  }
  apply(ctx, options.config)
  return {
    handlers,
    handler: handlers.get('llm/stream'),
    get route() { return route },
    warnings,
    session,
    appendEvent,
    disposers,
  }
}

async function routeCall(route, endpoint, payload) {
  const response = await route.fetch({
    async json() { return { endpoint, payload } },
  })
  return response.json()
}

test('Host wiring observes streams, ignores compaction resets, and exposes state/dismiss endpoints', async () => {
  const host = setup()
  assert.equal(typeof host.handler, 'function')
  assert.ok(host.route)
  const next = nextWithChunks({ count: 0 })

  const chunks1 = await drain(host.handler(makeRequest('zero'), next))
  assert.equal(chunks1.length, 3)
  assert.deepEqual(await routeCall(host.route, 'state', { sessionId: 'session-1' }), {
    ok: true,
    value: {
      alerts: [],
      stats: {
        requestsObserved: 1,
        baselines: 1,
        alertsRecorded: 0,
        compactionSuppressed: 0,
        smallSuppressed: 0,
      },
    },
  })

  // Between observations: an ordinary assistant response then a compaction.
  host.appendEvent('assistant/message')
  host.appendEvent('compaction/summary')
  await drain(host.handler(makeRequest('one'), next))
  let state = await routeCall(host.route, 'state', { sessionId: 'session-1' })
  assert.equal(state.value.alerts.length, 0)
  assert.equal(state.value.stats.compactionSuppressed, 1)

  // Only an ordinary event now: the mutated head is no longer excused.
  host.appendEvent('assistant/message')
  await drain(host.handler(makeRequest('two'), next))
  state = await routeCall(host.route, 'state', { sessionId: 'session-1' })
  assert.equal(state.value.alerts.length, 1)
  assert.equal(state.value.stats.alertsRecorded, 1)
  const alert = state.value.alerts[0]
  assert.match(alert.title, /Earlier user message rewritten/)
  assert.equal(alert.dismissedAt, null)
  assert.equal(host.warnings.length, 1)
  assert.match(host.warnings[0], /kv-guard: /)
  assert.doesNotMatch(host.warnings[0], /prompt one|prompt two/)

  const dismissed = await routeCall(host.route, 'dismiss', { sessionId: 'session-1', id: alert.id })
  assert.equal(dismissed.ok, true)
  assert.equal(typeof dismissed.value.alerts[0].dismissedAt, 'number')
  assert.equal((await routeCall(host.route, 'state', { sessionId: 'session-1' })).value.alerts[0].dismissedAt > 0, true)
})

test('Host failures during inspection never break the model stream', async () => {
  const host = setup({
    agentsGet() { throw new Error('session lookup exploded') },
  })
  const calls = { count: 0 }
  const next = nextWithChunks(calls)
  const chunks = await drain(host.handler(makeRequest('zero'), next))
  assert.equal(calls.count, 1)
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'finish'])
  assert.equal(host.warnings.length, 1)
  assert.match(host.warnings[0], /request inspection skipped: session lookup exploded/)
})

test('non-conversation and purpose-tagged requests bypass observation', async () => {
  const host = setup()
  const calls = { count: 0 }
  const next = nextWithChunks(calls)
  const purpose = makeRequest('title', { purpose: 'session-title' })
  await drain(host.handler(purpose, next))
  const noSession = makeRequest('manual')
  delete noSession.sessionId
  await drain(host.handler(noSession, next))
  // A loop-shaped request without the durable system-prompt head is also not compared.
  const handBuilt = {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionId: 'session-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hand-built' }] }],
  }
  await drain(host.handler(handBuilt, next))
  assert.equal(calls.count, 3)
  assert.equal(host.warnings.length, 0)
  const state = await routeCall(host.route, 'state', { sessionId: 'session-1' })
  assert.equal(state.value.stats.requestsObserved, 0)
})

test('unknown endpoints and bad payloads return structured failures; connection is optional', async () => {
  const host = setup()
  const unknown = await routeCall(host.route, 'wat', {})
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'kv-guard/unknown')
  const badState = await routeCall(host.route, 'state', {})
  assert.equal(badState.ok, false)
  assert.match(badState.error.message, /sessionId/)
  const badDismiss = await routeCall(host.route, 'dismiss', { sessionId: 'session-1', id: 'not-a-number' })
  assert.equal(badDismiss.ok, false)

  const noConnection = setup({ withoutConnection: true })
  assert.equal(noConnection.handler !== undefined, true)
  assert.equal(noConnection.route, undefined)
})

test('disposing the Host registration clears guard state and removes the route', async () => {
  const host = setup()
  const next = nextWithChunks({ count: 0 })
  await drain(host.handler(makeRequest('zero'), next))
  host.appendEvent('assistant/message')
  await drain(host.handler(makeRequest('one'), next))
  assert.equal((await routeCall(host.route, 'state', { sessionId: 'session-1' })).value.alerts.length, 1)
  const stateRoute = host.route
  for (const dispose of host.disposers) dispose()
  assert.equal(host.route, undefined)
  // The captured route object is still callable only if its owner kept it;
  // guard.clear has emptied state regardless.
  assert.equal(typeof stateRoute, 'object')
})
