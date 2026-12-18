/**
 * dsh-kv-guard Client half: a dismissible, expandable warning above the
 * composer when the Host reports a cache-busting prompt-prefix change.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-kv-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'kvGuard'
    const CHANNEL = '/kv-guard'
    const POLL_MS = 750
    const RETRY_MS = 2000

    const en = {
      title: 'KV cache guard',
      tokensAtRisk: 'estimated cached tokens at risk',
      blocksLost: 'earlier prompt blocks outside the shared prefix',
      details: 'Details',
      hideDetails: 'Hide details',
      dismiss: 'Dismiss',
      dismissing: 'Dismissing…',
      dismissLabel: 'Dismiss KV cache guard alert',
      before: 'Before',
      after: 'Now',
      estimateNote: 'Estimated from the structural prompt snapshot. Actual provider cache reuse and token counts can differ.',
      connectionError: 'KV cache guard cannot reach its Host. Retrying…',
      dismissFailed: 'Could not dismiss the alert. Check that the Host is running, then try again.',
    }

    const dockStyle = {
      boxSizing: 'border-box',
      width: 'calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
      margin: '0 auto',
    }

    const cardStyle = {
      boxSizing: 'border-box',
      width: '100%',
      maxWidth: 'calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset))',
      margin: '0 auto',
      padding: '8px 10px',
      border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l2))',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
    }

    const rowStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'flex-start',
      gap: '6px 9px',
      minWidth: 0,
    }

    const glyphStyle = {
      display: 'inline-flex',
      flex: 'none',
      alignItems: 'center',
      justifyContent: 'center',
      width: 26,
      height: 26,
      borderRadius: '999px',
      color: 'var(--dsw-alias-state-warn-primary)',
      background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent)',
    }

    const copyStyle = {
      flex: '1 1 200px',
      minWidth: 0,
      display: 'flex',
      flexDirection: 'column',
      gap: 1,
    }

    const headingStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'baseline',
      columnGap: 8,
      rowGap: 1,
      minWidth: 0,
      fontSize: 13,
      lineHeight: '20px',
    }

    const eyebrowStyle = {
      fontWeight: 600,
      color: 'var(--dsw-alias-label-primary)',
    }

    const alertTitleStyle = {
      fontWeight: 500,
      color: 'var(--dsw-alias-state-warn-primary)',
      minWidth: 0,
      overflowWrap: 'anywhere',
    }

    const metaStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      columnGap: 6,
      rowGap: 1,
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary)',
      fontVariantNumeric: 'tabular-nums',
    }

    const actionsStyle = {
      display: 'flex',
      flex: '0 1 auto',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      gap: 6,
      marginLeft: 'auto',
      maxWidth: '100%',
    }

    const buttonStyle = {
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 'var(--dsw-radius-sm)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      padding: '2px 8px',
      font: 'inherit',
      fontSize: 12,
      lineHeight: '18px',
      cursor: 'pointer',
    }

    const detailsStyle = {
      marginTop: 8,
      paddingTop: 8,
      borderTop: '1px solid var(--dsw-alias-border-l1)',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
      lineHeight: '18px',
      overflowWrap: 'anywhere',
    }

    const paragraphStyle = {
      margin: '0 0 4px',
    }

    const comparisonStyle = {
      display: 'grid',
      gridTemplateColumns: 'max-content minmax(0, 1fr)',
      gap: '2px 8px',
      margin: '6px 0',
      padding: '6px 8px',
      borderRadius: 'var(--dsw-radius-sm)',
      background: 'var(--dsw-alias-bg-layer-2)',
    }

    const comparisonLabelStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontWeight: 500,
    }

    const comparisonTextStyle = {
      color: 'var(--dsw-alias-label-primary)',
      overflowWrap: 'anywhere',
    }

    const noteStyle = {
      margin: '6px 0 0',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 11,
      lineHeight: '16px',
    }

    const errorStyle = {
      marginTop: 2,
      color: 'var(--dsw-alias-state-error-primary)',
      fontSize: 12,
      lineHeight: '18px',
      overflowWrap: 'anywhere',
    }

    // Keeps the live region and post-dismiss focus sink mounted without taking layout space.
    const srOnlyStyle = {
      position: 'absolute',
      width: 1,
      height: 1,
      padding: 0,
      margin: -1,
      overflow: 'hidden',
      clip: 'rect(0, 0, 0, 0)',
      whiteSpace: 'nowrap',
      border: 0,
    }

    function formatCount(value) {
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0) return '0'
      try {
        return new Intl.NumberFormat(undefined, {
          notation: number >= 1000 ? 'compact' : 'standard',
          maximumFractionDigits: 1,
        }).format(Math.round(number))
      } catch {
        return Math.round(number).toLocaleString()
      }
    }

    async function callHost(endpoint, payload, signal) {
      try {
        const response = await fetch(`api${CHANNEL}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint, payload }),
          ...(signal === undefined ? {} : { signal }),
        })
        if (!response.ok) {
          return { ok: false, error: { message: `HTTP ${response.status}` } }
        }
        return await response.json()
      } catch (error) {
        if (signal?.aborted) return { ok: false, aborted: true, error: { message: 'aborted' } }
        return {
          ok: false,
          error: { message: error instanceof Error ? error.message : String(error) },
        }
      }
    }

    function GuardIcon() {
      return h('svg', {
        viewBox: '0 0 20 20',
        width: 17,
        height: 17,
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', {
        d: 'M10 2.5 18 16.5H2L10 2.5Z',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M10 7v4.2',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
      }),
      h('circle', { cx: 10, cy: 14, r: 1, fill: 'currentColor' }))
    }

    function GuardAlert({ sessionId, t }) {
      const translate = typeof t === 'function'
        ? t
        : key => (Object.hasOwn(en, key) ? en[key] : key)
      const [snapshot, setSnapshot] = useState(null)
      const [expanded, setExpanded] = useState(false)
      const [busy, setBusy] = useState(false)
      const [pollError, setPollError] = useState(false)
      const [actionError, setActionError] = useState(null)
      const focusRef = useRef(null)

      useEffect(() => {
        setSnapshot(null)
        setExpanded(false)
        setBusy(false)
        setPollError(false)
        setActionError(null)
      }, [sessionId])

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
        let stopped = false
        let timer
        let controller

        async function poll() {
          controller = new AbortController()
          const result = await callHost('state', { sessionId }, controller.signal)
          if (stopped) return
          if (result.ok) {
            setSnapshot(result.value)
            setPollError(false)
          } else if (!result.aborted) {
            setPollError(true)
          }
          timer = setTimeout(poll, result.ok ? POLL_MS : RETRY_MS)
        }

        void poll()
        return () => {
          stopped = true
          clearTimeout(timer)
          controller?.abort()
        }
      }, [sessionId])

      const alerts = Array.isArray(snapshot?.alerts) ? snapshot.alerts : []
      const alert = alerts.length > 0 ? alerts[alerts.length - 1] : undefined
      const latestId = alert?.id

      useEffect(() => {
        setExpanded(false)
        setBusy(false)
        setActionError(null)
      }, [latestId])

      const hasAlert = alert !== undefined && alert.dismissedAt === null
      const alertId = hasAlert ? alert.id : undefined
      const detailsId = hasAlert ? `kv-guard-details-${alert.id}` : undefined
      const liveText = hasAlert
        ? `${translate('title')}: ${alert.title}. ≈ ${formatCount(alert.lostTokensApprox)} ${translate('tokensAtRisk')}.`
        : ''

      async function dismiss() {
        if (busy) return
        setBusy(true)
        setActionError(null)
        const result = await callHost('dismiss', { sessionId, id: alertId })
        if (result.ok) {
          setBusy(false)
          setSnapshot(result.value)
          // The clicked button unmounts with the banner. Move focus to the
          // always-mounted status sink so keyboard users do not lose their place.
          setTimeout(() => {
            focusRef.current?.focus?.({ preventScroll: true })
          }, 0)
        } else {
          setBusy(false)
          if (!result.aborted) setActionError(translate('dismissFailed'))
        }
      }

      // This hidden region is mounted for the lifetime of the dock entry. Its
      // text changing after a poll is announced consistently by screen readers,
      // unlike a newly inserted role=alert node that also contains buttons.
      const liveRegion = h('span', {
        ref: focusRef,
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        'aria-label': translate('title'),
        tabIndex: -1,
        style: srOnlyStyle,
      }, liveText)

      let banner = null
      if (hasAlert) {
        const errorText = actionError
          ?? (pollError ? translate('connectionError') : null)
        const dismissButtonStyle = busy
          ? { ...buttonStyle, opacity: 0.6, cursor: 'progress' }
          : buttonStyle

        banner = h('div', { style: dockStyle, 'data-kv-guard': 'alert' },
          h('div', {
            style: cardStyle,
            role: 'group',
            'aria-label': translate('title'),
            'data-kv-guard-alert': alert.id,
          },
          h('div', { style: rowStyle },
            h('span', { style: glyphStyle, 'aria-hidden': 'true' }, h(GuardIcon)),
            h('div', { style: copyStyle },
              h('div', { style: headingStyle },
                h('span', { style: eyebrowStyle }, translate('title')),
                h('span', { style: alertTitleStyle }, alert.title)),
              h('div', { style: metaStyle },
                h('span', null, `≈ ${formatCount(alert.lostTokensApprox)} ${translate('tokensAtRisk')}`),
                h('span', { 'aria-hidden': 'true' }, '·'),
                h('span', null, `${alert.lostBlocks} ${translate('blocksLost')}`)),
              errorText === null
                ? null
                : h('div', { style: errorStyle, role: 'status' }, errorText)),
            h('div', { style: actionsStyle },
              h('button', {
                type: 'button',
                style: buttonStyle,
                'aria-expanded': expanded,
                'aria-controls': detailsId,
                onClick: () => { setExpanded(value => !value) },
              }, expanded ? translate('hideDetails') : translate('details')),
              h('button', {
                type: 'button',
                style: dismissButtonStyle,
                'aria-label': translate('dismissLabel'),
                'aria-busy': busy,
                disabled: busy,
                onClick: () => { void dismiss() },
              }, busy ? translate('dismissing') : translate('dismiss')))),
          h('div', { id: detailsId, style: detailsStyle, hidden: !expanded },
            h('p', { style: paragraphStyle }, alert.summary),
            h('p', { style: paragraphStyle }, alert.detail),
            alert.before !== undefined || alert.after !== undefined
              ? h('div', { style: comparisonStyle },
                h('span', { style: comparisonLabelStyle }, translate('before')),
                h('span', { style: comparisonTextStyle }, alert.before || '—'),
                h('span', { style: comparisonLabelStyle }, translate('after')),
                h('span', { style: comparisonTextStyle }, alert.after || '—'))
              : null,
            h('p', { style: noteStyle }, translate('estimateNote')))))
      }

      // Keep the same root child shape for the empty and alert states so React
      // retains the live-region span fiber and its focus target across alerts.
      return h(React.Fragment, null, liveRegion, banner)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en }), 'kv-guard: locale')
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'kv-guard',
          order: 5,
          locale: NS,
        }, GuardAlert))
      },
    }
  },
})
