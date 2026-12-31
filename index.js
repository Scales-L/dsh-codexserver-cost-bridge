/**
 * dsh-codexserver-cost-bridge — Host-side DSH plugin (previously codex-cost-bridge).
 *
 * Codex App Server turns (Codex provider in DSH) record their native usage only
 * in the session projection (`tavloCodex.usage`), so DSH's own cost meter shows
 * 0 tokens for them. This plugin mirrors those counters into dsh-cost-meter's
 * official external-usage snapshot (`external_usage.json`) as daily totals, so
 * the bridge is additive and never competes with cost-meter's own ledger.
 */
import os from 'node:os'
import path from 'node:path'
import { CodexCostBridge } from './lib/bridge.js'
import { mountPetBalance } from './lib/pet-adapter.js'
import { resolveCostMeterDir } from './lib/pricing-adapter.js'
import { mountSessionView } from './lib/session-view.js'

export const name = 'dsh-codexserver-cost-bridge'

export function apply(ctx, config = {}) {
  const env = process.env
  const dshHome = config.dshHome || env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profileDir = config.profileDir || env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', env.DSH_PROFILE || 'desktop')
  const logger = {
    info: (...args) => console.log(...args),
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args),
  }
  const bridge = new CodexCostBridge({
    dshHome,
    profileDir,
    costMeterDir: config.costMeterDir || resolveCostMeterDir({ dshHome, profileDir }) || '',
    source: config.sourceName || 'Codex App Server',
    importExisting: config.importExisting !== false,
    intervalMs: Math.max(5, Number(config.intervalSeconds) || 15) * 1000,
    heartbeatMs: Math.max(30, Number(config.heartbeatSeconds) || 60) * 1000,
    logger,
  })

  bridge.start()
  // dsh-pet companion: register the "codex" balance provider once dsh-pet's
  // host service is available, so the pet bubble can show Codex usage/cost
  // instead of "当前服务商暂不支持余额查询". Optional; never required for
  // the cost-meter sync above.
  const pet = mountPetBalance(ctx, {
    enabled: config.petBalance !== false,
    statePath: bridge.statePath,
    ledgerPath: bridge.ledgerPath,
    costMeterDir: config.costMeterDir || resolveCostMeterDir({ dshHome, profileDir }) || '',
    logger,
  })
  // Client "Codex 用量" conversation tab: same-origin route exposing the
  // per-conversation slice of the bridge's own state (state v2). Cost-meter's
  // session cost detail is ledger-only, so this tab sits next to it.
  mountSessionView(ctx, bridge, { logger })
  const disposeAll = () => {
    pet.dispose()
    bridge.stop()
  }
  try {
    ctx.effect(() => () => disposeAll(), 'dsh-codexserver-cost-bridge: external usage sync timer')
  } catch {
    if (typeof ctx.on === 'function') ctx.on('dispose', disposeAll)
  }
  bridge.pet = pet
  return bridge
}
