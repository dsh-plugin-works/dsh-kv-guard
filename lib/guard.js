/**
 * Stateful, framework-independent cache-prefix guard.
 *
 * The Cordis Host adapter (index.js) owns observability and timing. This module
 * owns only the per-session baselines, bounded alert ring, and dismissal state,
 * which makes the behavior straightforward to test without DSH running.
 */

import { analyzePrefixChange, createPromptSnapshot } from './prefix-guard.js'

const MAX_TRACKED_SESSIONS = 200

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  ignoreCompaction: true,
  minimumLostTokens: 0,
  maxAlertsPerSession: 8,
})

function booleanOption(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function integerOption(value, fallback, minimum) {
  return Number.isSafeInteger(value) && value >= minimum ? value : fallback
}

/** Defensive config coercion: malformed row config falls back to documented defaults. */
export function resolveGuardConfig(input) {
  const value = input && typeof input === 'object' ? input : {}
  return {
    enabled: booleanOption(value.enabled, DEFAULT_CONFIG.enabled),
    ignoreCompaction: booleanOption(value.ignoreCompaction, DEFAULT_CONFIG.ignoreCompaction),
    minimumLostTokens: integerOption(value.minimumLostTokens, DEFAULT_CONFIG.minimumLostTokens, 0),
    maxAlertsPerSession: integerOption(value.maxAlertsPerSession, DEFAULT_CONFIG.maxAlertsPerSession, 1),
  }
}

function emptyStats() {
  return {
    requestsObserved: 0,
    baselines: 0,
    alertsRecorded: 0,
    compactionSuppressed: 0,
    smallSuppressed: 0,
  }
}

/**
 * Create one independent guard instance (one per mounted Host plugin).
 *
 * @param {object} [config] row config; malformed values fall back defensively.
 */
export function createGuard(config) {
  const settings = resolveGuardConfig(config)
  const sessions = new Map()
  const adapterIds = new WeakMap()
  let nextAdapterId = 1
  let nextAlertId = 1

  function adapterId(adapter) {
    if (adapter === null || adapter === undefined || (typeof adapter !== 'object' && typeof adapter !== 'function')) {
      return 0
    }
    let id = adapterIds.get(adapter)
    if (id === undefined) {
      id = nextAdapterId
      nextAdapterId += 1
      adapterIds.set(adapter, id)
    }
    return id
  }

  function sessionState(sessionId) {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value
        sessions.delete(oldest)
      }
      state = {
        baselines: new Map(),
        alerts: [],
        stats: emptyStats(),
      }
      sessions.set(sessionId, state)
    }
    return state
  }

  function cloneAlerts(alerts) {
    if (typeof structuredClone === 'function') return structuredClone(alerts)
    return JSON.parse(JSON.stringify(alerts))
  }

  function view(sessionId) {
    const state = sessions.get(sessionId)
    if (state === undefined) {
      return { alerts: [], stats: emptyStats() }
    }
    return {
      alerts: cloneAlerts(state.alerts),
      stats: {
        requestsObserved: state.stats.requestsObserved,
        baselines: state.baselines.size,
        alertsRecorded: state.stats.alertsRecorded,
        compactionSuppressed: state.stats.compactionSuppressed,
        smallSuppressed: state.stats.smallSuppressed,
      },
    }
  }

  /**
   * Observe one eligible conversation request. Returns the newly recorded alert
   * (or null). Always advances the baseline for the request's cache identity.
   *
   * @param {object} request - full GenerateOptions observed at llm/stream.
   * @param {{modelInfo?: object, adapterKind?: string, adapter?: object, sawCompaction?: boolean}} [meta]
   */
  function inspect(request, meta = {}) {
    if (!settings.enabled) return null
    if (!request || typeof request.sessionId !== 'string' || request.sessionId.length === 0) return null
    if (typeof request.provider !== 'string' || typeof request.model !== 'string') return null
    if (!Array.isArray(request.messages)) return null

    const snapshot = createPromptSnapshot(request, {
      modelInfo: meta.modelInfo,
      adapterKind: meta.adapterKind,
    })
    const session = sessionState(request.sessionId)
    const routeKey = `${request.provider}\u0000${request.model}\u0000${adapterId(meta.adapter)}`
    const previous = session.baselines.get(routeKey)
    session.baselines.set(routeKey, snapshot)
    session.stats.requestsObserved += 1

    if (previous === undefined) return null

    if (meta.sawCompaction === true && settings.ignoreCompaction) {
      session.stats.compactionSuppressed += 1
      return null
    }

    const change = analyzePrefixChange(previous, snapshot)
    if (change === null) return null

    if (change.lostTokensApprox < settings.minimumLostTokens) {
      session.stats.smallSuppressed += 1
      return null
    }

    const alert = {
      id: nextAlertId,
      sessionId: request.sessionId,
      time: Date.now(),
      provider: request.provider,
      model: request.model,
      dismissedAt: null,
      ...change,
    }
    nextAlertId += 1
    session.alerts.push(alert)
    session.stats.alertsRecorded += 1
    if (session.alerts.length > settings.maxAlertsPerSession) {
      session.alerts.splice(0, session.alerts.length - settings.maxAlertsPerSession)
    }
    return alert
  }

  /**
   * Acknowledge the newest alert the UI saw. Older alerts are superseded and
   * marked dismissed through the same id so they never resurface underneath it.
   */
  function dismiss(sessionId, id) {
    const state = sessions.get(sessionId)
    if (state === undefined) return view(sessionId)
    const dismissedAt = Date.now()
    for (const alert of state.alerts) {
      if (alert.id <= id && alert.dismissedAt === null) alert.dismissedAt = dismissedAt
    }
    return view(sessionId)
  }

  function clear() {
    sessions.clear()
  }

  return {
    config: Object.freeze({ ...settings }),
    inspect,
    view,
    dismiss,
    clear,
  }
}
