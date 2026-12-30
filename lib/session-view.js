/**
 * Session-scoped Codex usage HTTP endpoint for the client "Codex 用量" tab.
 *
 * The browser half (client.js) registers a `conversation.view` tab and reads
 * `GET /codex-cost-bridge/session?id=<DSH session id>` on the same origin.
 * dsh-cost-meter's session cost detail is ledger-driven and has no place to
 * attach external (non-ledger) usage, so the bridge exposes its own
 * conversation-level view next to the "费用" tab instead of editing cost-meter.
 *
 * The route is registered on DSH's webServer without its own access check, so
 * every request goes through the connection service's Host/Origin/browser
 * credential check first and fails closed when that check is unavailable.
 */
import { SESSION_ROUTE } from './usage.js'

export { SESSION_ROUTE }

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

function send(res, status, payload, extra = {}) {
  const body = `${JSON.stringify(payload)}\n`
  res.writeHead(status, { ...JSON_HEADERS, ...extra })
  res.end(body)
}

function rejectUntrusted(ctx, req, res, logger) {
  let rejection
  try {
    const connection = ctx.get?.('connection')
    if (connection === undefined || typeof connection.requestRejection !== 'function') {
      logger?.warn?.('[codex-cost-bridge] connection service unavailable; refused session usage request')
      send(res, 503, { ok: false, error: 'DSH connection service unavailable' })
      return true
    }
    rejection = connection.requestRejection({ headers: req.headers })
  } catch (error) {
    logger?.warn?.('[codex-cost-bridge] requestRejection failed; refused session usage request', error)
    send(res, 503, { ok: false, error: 'DSH trust check failed' })
    return true
  }
  if (rejection === undefined) return false
  send(res, rejection, { ok: false, error: 'untrusted request origin' })
  return true
}

export function createSessionHandler(ctx, bridge, { logger } = {}) {
  return async function handleSessionUsage(req, res) {
    if (rejectUntrusted(ctx, req, res, logger)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, HEAD' })
      return
    }
    let url
    try {
      url = new URL(req.url ?? SESSION_ROUTE, 'http://localhost')
    } catch {
      send(res, 400, { ok: false, error: 'bad request url' })
      return
    }
    const id = String(url.searchParams.get('id') || url.searchParams.get('session') || '')
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) {
      send(res, 400, { ok: false, error: 'missing or invalid session id' })
      return
    }
    // Refresh from the projection cache so the tab is current; if the sync is
    // temporarily unavailable, still answer from the last synced state.
    try {
      await bridge.runOnce()
    } catch {
      /* serve last known state */
    }
    const usage = bridge.sessionUsage(id)
    send(res, 200, {
      ok: true,
      generatedAt: new Date().toISOString(),
      source: bridge.source || 'Codex App Server',
      display: bridge.displayInfo?.() || { currency: 'CNY', rate: 1 },
      ...usage,
    })
  }
}

/** Register the session usage route on DSH's webServer. Returns the path. */
export function mountSessionView(ctx, bridge, { logger } = {}) {
  try {
    if (typeof ctx.inject !== 'function') return null
    ctx.inject(['webServer'], (webCtx) => {
      try {
        webCtx.effect(
          () => webCtx.webServer.register({ kind: 'exact', path: SESSION_ROUTE, handler: createSessionHandler(ctx, bridge, { logger }) }),
          'codex-cost-bridge: session usage route',
        )
      } catch (error) {
        logger?.warn?.(`[codex-cost-bridge] registering ${SESSION_ROUTE} failed`, error)
      }
    })
  } catch (error) {
    logger?.warn?.('[codex-cost-bridge] webServer injection failed', error)
  }
  return SESSION_ROUTE
}
