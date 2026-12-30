/**
 * Pricing adapter: reuses dsh-cost-meter's own price table, peak-hour rules,
 * rate history and CNY exchange rate so bridged amounts match what cost-meter
 * would have charged had DSH recorded the call itself.
 *
 * We import two small library files straight from the installed cost-meter
 * package (its `exports` map does not expose them) and never modify them.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const moduleCache = new Map()
// Provider ids tried in order. Codex native usage carries no provider id, only
// a model id; cost-meter's price table is keyed by model with per-provider
// overrides, and unknown providers fall through to the shared model table.
const PROVIDERS = ['codex', 'deepseek', 'deepseek-official', 'deepseek-account', '']

export function resolveCostMeterDir({ dshHome, profileDir, override, env = process.env } = {}) {
  const candidates = []
  if (override) candidates.push(override)
  if (env.DSH_CODEX_BRIDGE_COST_METER_DIR) candidates.push(env.DSH_CODEX_BRIDGE_COST_METER_DIR)
  if (profileDir) candidates.push(path.join(profileDir, 'node_modules', 'dsh-cost-meter'))
  if (env.DSH_PROFILE_DIR) candidates.push(path.join(env.DSH_PROFILE_DIR, 'node_modules', 'dsh-cost-meter'))
  if (dshHome) {
    const profile = env.DSH_PROFILE || 'desktop'
    candidates.push(path.join(dshHome, 'profiles', profile, 'node_modules', 'dsh-cost-meter'))
    try {
      for (const name of readdirSync(path.join(dshHome, 'profiles'))) {
        candidates.push(path.join(dshHome, 'profiles', name, 'node_modules', 'dsh-cost-meter'))
      }
    } catch {
      /* no profiles directory */
    }
  }
  for (const dir of candidates) {
    if (!dir) continue
    if (existsSync(path.join(dir, 'lib', 'pricing.js')) && existsSync(path.join(dir, 'lib', 'exchange-rates.js'))) return dir
  }
  return null
}

export async function loadPricingModules(costMeterDir) {
  if (moduleCache.has(costMeterDir)) return moduleCache.get(costMeterDir)
  const pricing = await import(pathToFileURL(path.join(costMeterDir, 'lib', 'pricing.js')).href)
  const exchange = await import(pathToFileURL(path.join(costMeterDir, 'lib', 'exchange-rates.js')).href)
  if (
    typeof pricing.providerPriceEntryFor !== 'function' ||
    typeof pricing.costOf !== 'function' ||
    typeof pricing.usdFromCost !== 'function'
  ) {
    throw new Error(`dsh-cost-meter at ${costMeterDir} does not expose the expected pricing API`)
  }
  const mods = { pricing, exchange }
  moduleCache.set(costMeterDir, mods)
  return mods
}

/**
 * Reads cost-meter's ledger.json and returns its `config` object. The ledger is
 * large and rewritten atomically, so it is re-read only when its size or mtime
 * changes; a transient parse failure falls back to the last good config.
 */
export function createConfigReader(ledgerPath) {
  let stamp = null
  let lastGood = null
  return function readConfig() {
    let st
    try {
      st = statSync(ledgerPath)
    } catch (err) {
      if (lastGood) return lastGood
      throw new Error(`dsh-cost-meter ledger not found at ${ledgerPath} (${err.code || err.message})`)
    }
    if (stamp && lastGood && st.mtimeMs === stamp.mtimeMs && st.size === stamp.size) return lastGood
    let json
    try {
      json = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    } catch (err) {
      if (lastGood) return lastGood
      throw new Error(`could not read dsh-cost-meter ledger config: ${err.message}`)
    }
    const config = json?.config
    if (!config || typeof config !== 'object' || !config.prices) {
      if (lastGood) return lastGood
      throw new Error('dsh-cost-meter ledger has no usable config/prices')
    }
    stamp = { mtimeMs: st.mtimeMs, size: st.size }
    lastGood = config
    return config
  }
}

/**
 * Price one delta. Returns null when the model is unknown to cost-meter
 * (caller parks the delta as pending instead of booking a zero-cost entry).
 * Reasoning tokens are excluded from costOf's input: for Codex they are already
 * inside outputTokens, and costOf would bill them again if a price listed a
 * separate reasoning rate. They are still kept in the snapshot for display.
 */
export function priceTokens(modules, config, model, tokens, atMs) {
  if (!model) return null
  const { pricing, exchange } = modules
  const prices = config?.prices
  const options = { mode: config?.priceMatch === 'exact' ? 'exact' : 'auto', overrides: config?.priceOverrides }
  let resolved = null
  for (const provider of PROVIDERS) {
    let candidate
    try {
      candidate = pricing.providerPriceEntryFor(provider, model, prices, options)
    } catch {
      candidate = null
    }
    if (candidate && candidate.priced) {
      resolved = candidate
      break
    }
  }
  if (!resolved) return null
  const peak = {
    enabled: (resolved.billingMode === 'deepseek-peak' || resolved.billingMode === 'utc-peak') && config?.peakEnabled === true,
    effectiveAtMs: Date.parse(config?.peakEffectiveAt ?? ''),
    windows: config?.peakWindows,
    holidays: config?.peakHolidays,
  }
  const billable = {
    input: tokens.input || 0,
    output: tokens.output || 0,
    cacheRead: tokens.cacheRead || 0,
    cacheWrite: tokens.cacheWrite || 0,
    reasoning: 0,
  }
  let cost
  try {
    cost = pricing.costOf(billable, resolved.entry, atMs, peak)
  } catch {
    return null
  }
  let cny = config?.exchangeRate
  try {
    const rates = exchange?.fxRatesOf?.(config)
    if (rates && Number.isFinite(rates.CNY)) cny = rates.CNY
  } catch {
    /* fall back to the manual exchangeRate / 1 below */
  }
  let usd
  try {
    usd = pricing.usdFromCost(cost, resolved.currency, cny)
  } catch {
    return null
  }
  if (!Number.isFinite(usd) || usd < 0) return null
  return { costUsd: usd, currency: resolved.currency, billingMode: resolved.billingMode || '' }
}
