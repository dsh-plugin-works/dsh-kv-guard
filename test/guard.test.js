import test from 'node:test'
import assert from 'node:assert/strict'

import { createGuard, resolveGuardConfig } from '../lib/guard.js'

let nextId = 1

function systemMessage(text) {
  return {
    id: `message-${nextId++}`,
    role: 'system',
    source: { kind: 'system-prompt', sections: [{ name: 'base', state: 'active', order: 0, contentIndex: 0 }] },
    content: [{ type: 'text', text }],
  }
}

function userMessage(text) {
  return {
    id: `message-${nextId++}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
}

function request(messages, extra = {}) {
  return {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionId: 'session-1',
    messages,
    ...extra,
  }
}

function changing(sessionId, text, extra = {}) {
  return request([
    systemMessage('stable system head'),
    userMessage(`prompt version ${text}`),
    userMessage('a trailing reminder that should remain cached'),
  ], { sessionId, ...extra })
}

function alertingGuard(config = {}) {
  const guard = createGuard({ minimumLostTokens: 0, ...config })
  guard.inspect(changing('session-1', '0'))
  const alert = guard.inspect(changing('session-1', '1'))
  assert.ok(alert)
  return { guard, alert }
}

test('resolveGuardConfig applies defaults and rejects malformed values', () => {
  assert.deepEqual(resolveGuardConfig(undefined), {
    enabled: true,
    ignoreCompaction: true,
    minimumLostTokens: 0,
    maxAlertsPerSession: 8,
  })
  assert.deepEqual(resolveGuardConfig({
    enabled: false,
    ignoreCompaction: false,
    minimumLostTokens: 40,
    maxAlertsPerSession: 3,
  }), {
    enabled: false,
    ignoreCompaction: false,
    minimumLostTokens: 40,
    maxAlertsPerSession: 3,
  })
  assert.deepEqual(resolveGuardConfig({
    enabled: 'yes',
    ignoreCompaction: 1,
    minimumLostTokens: -4,
    maxAlertsPerSession: 0,
  }), {
    enabled: true,
    ignoreCompaction: true,
    minimumLostTokens: 0,
    maxAlertsPerSession: 8,
  })
})

test('the first request is a baseline and an append-only next request is silent', () => {
  const guard = createGuard()
  const first = request([systemMessage('stable system head'), userMessage('hello')])
  assert.equal(guard.inspect(first), null)
  assert.deepEqual(guard.view('session-1').alerts, [])
  assert.equal(guard.view('session-1').stats.requestsObserved, 1)
  assert.equal(guard.view('session-1').stats.baselines, 1)

  const second = request([
    ...first.messages,
    { id: 'assistant-1', role: 'assistant', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' }, content: [{ type: 'text', text: 'hi' }] },
    userMessage('follow-up'),
  ])
  assert.equal(guard.inspect(second), null)
  assert.equal(guard.view('session-1').stats.requestsObserved, 2)
  assert.equal(guard.view('session-1').stats.alertsRecorded, 0)
})

test('a rewritten earlier prompt block records one complete alert', () => {
  const guard = createGuard()
  const first = request([
    systemMessage('stable system head'),
    userMessage('original user prompt'),
    userMessage('tail stays put'),
  ])
  const second = request([
    systemMessage('stable system head'),
    userMessage('mutated user prompt with more text'),
    userMessage('tail stays put'),
  ])
  assert.equal(guard.inspect(first), null)
  const alert = guard.inspect(second)
  assert.ok(alert)
  assert.match(alert.title, /Earlier user message rewritten/)
  assert.equal(alert.sessionId, 'session-1')
  assert.equal(alert.provider, 'deepseek-official')
  assert.equal(alert.model, 'deepseek-flash')
  assert.equal(alert.kind, 'history')
  assert.equal(alert.commonBlocks, 1)
  assert.equal(alert.previousBlocks, 3)
  assert.equal(alert.currentBlocks, 3)
  assert.equal(alert.lostBlocks, 2)
  assert.ok(alert.lostChars > 0)
  assert.ok(alert.lostTokensApprox > 0)
  assert.ok(alert.id > 0)
  assert.equal(alert.dismissedAt, null)
  assert.match(alert.detail, /First difference: prompt block 2 of 3/)
  assert.equal(guard.view('session-1').alerts.length, 1)
  assert.equal(guard.view('session-1').stats.alertsRecorded, 1)
})

test('the mutated request establishes the next baseline, so a repeat retry does not alert again', () => {
  const { guard, alert } = alertingGuard()
  assert.ok(alert)
  assert.equal(guard.inspect(changing('session-1', '1')), null)
  assert.equal(guard.view('session-1').alerts.length, 1)
  assert.equal(guard.view('session-1').stats.alertsRecorded, 1)
})

test('dismissal acknowledges the latest alert and supersedes older alerts', () => {
  const { guard, alert: firstAlert } = alertingGuard()
  const secondAlert = guard.inspect(changing('session-1', '2'))
  assert.ok(secondAlert.id > firstAlert.id)
  const view = guard.dismiss('session-1', secondAlert.id)
  assert.equal(view.alerts.length, 2)
  assert.equal(view.alerts.every(alert => typeof alert.dismissedAt === 'number'), true)

  // A fresh alert after dismissal is visible again.
  const thirdAlert = guard.inspect(changing('session-1', '3'))
  assert.equal(thirdAlert.dismissedAt, null)
  assert.equal(guard.view('session-1').alerts.at(-1).id, thirdAlert.id)
})

test('different session ids, routes, and adapter instances keep independent baselines', () => {
  const adapterA = { name: 'adapter-a' }
  const adapterB = { name: 'adapter-b' }
  const guard = createGuard()
  const baseMessages = [systemMessage('stable system head'), userMessage('version 0')]
  const changedMessages = [systemMessage('stable system head'), userMessage('version 1')]

  assert.equal(guard.inspect(request(baseMessages), { adapter: adapterA }), null)
  assert.equal(guard.inspect(request(changedMessages, { sessionId: 'session-2' }), { adapter: adapterA }), null)
  assert.equal(guard.inspect(request(changedMessages, { provider: 'other-provider' }), { adapter: adapterA }), null)
  assert.equal(guard.inspect(request(changedMessages, { model: 'other-model' }), { adapter: adapterA }), null)

  // Same provider/model, new adapter object = a new cache identity and baseline.
  assert.equal(guard.inspect(request(changedMessages), { adapter: adapterB }), null)

  // The original route/session still remembers version 0 and now catches version 1.
  const alert = guard.inspect(request(changedMessages), { adapter: adapterA })
  assert.ok(alert)
  assert.match(alert.title, /Earlier user message rewritten/)
  assert.equal(guard.view('session-2').alerts.length, 0)
})

test('compaction resets are ignored by default but still advance the baseline', () => {
  const guard = createGuard()
  assert.equal(guard.inspect(changing('session-1', '0')), null)
  assert.equal(guard.inspect(changing('session-1', '1'), { sawCompaction: true }), null)
  assert.equal(guard.view('session-1').stats.compactionSuppressed, 1)
  assert.equal(guard.view('session-1').stats.alertsRecorded, 0)

  const afterCompaction = guard.inspect(changing('session-1', '2'))
  assert.ok(afterCompaction)
  assert.match(afterCompaction.title, /Earlier user message rewritten/)
})

test('ignoreCompaction: false reports compaction rewrites, and enabled: false disables inspection', () => {
  const optIn = createGuard({ ignoreCompaction: false })
  optIn.inspect(changing('session-1', '0'))
  assert.ok(optIn.inspect(changing('session-1', '1'), { sawCompaction: true }))

  const disabled = createGuard({ enabled: false })
  assert.equal(disabled.inspect(changing('session-1', '0')), null)
  assert.equal(disabled.inspect(changing('session-1', '1')), null)
  assert.equal(disabled.view('session-1').stats.requestsObserved, 0)
})

test('minimumLostTokens suppresses small structural changes without losing the baseline', () => {
  const guard = createGuard({ minimumLostTokens: 100000 })
  guard.inspect(changing('session-1', '0'))
  assert.equal(guard.inspect(changing('session-1', '1')), null)
  assert.equal(guard.view('session-1').stats.smallSuppressed, 1)
  assert.equal(guard.view('session-1').alerts.length, 0)
  // The baseline advanced, so the same request is now stable rather than triggering later.
  assert.equal(guard.inspect(changing('session-1', '1')), null)
  assert.equal(guard.view('session-1').stats.alertsRecorded, 0)
})

test('the alert ring is bounded and keeps the newest alerts', () => {
  const guard = createGuard({ maxAlertsPerSession: 2 })
  guard.inspect(changing('session-1', '0'))
  const one = guard.inspect(changing('session-1', '1'))
  const two = guard.inspect(changing('session-1', '2'))
  const three = guard.inspect(changing('session-1', '3'))
  const view = guard.view('session-1')
  assert.equal(view.alerts.length, 2)
  assert.deepEqual(view.alerts.map(alert => alert.id), [two.id, three.id])
  assert.ok(one.id < two.id)
  assert.equal(view.stats.alertsRecorded, 3)
})

test('clear drops all guard state and malformed requests are ignored', () => {
  const { guard } = alertingGuard()
  assert.equal(guard.inspect(null), null)
  assert.equal(guard.inspect({ sessionId: 'x', provider: 'p', model: 'm', messages: 'not-an-array' }), null)
  guard.clear()
  assert.deepEqual(guard.view('session-1'), {
    alerts: [],
    stats: {
      requestsObserved: 0,
      baselines: 0,
      alertsRecorded: 0,
      compactionSuppressed: 0,
      smallSuppressed: 0,
    },
  })
  assert.equal(guard.inspect(changing('session-1', '4')), null)
})
