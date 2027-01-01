/**
 * Built-in price snapshot and the tiny subset of the pricing API the bridge
 * needs. It lets the bridge keep pricing Codex usage when dsh-cost-meter is not
 * installed (or its ledger cannot be read), using the same table shape and
 * peak-hour rules so amounts stay comparable across both modes.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SNAPSHOT = JSON.parse(readFileSync(fileURLToPath(new URL('./fallback-pricing.json', import.meta.url)), 'utf8'))
const num = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}
const modelNames = (model) => {
  const raw = String(model || '').trim().toLowerCase()
  const short = raw.split('/').pop()
  return raw === short ? [raw] : [raw, short]
}

function entryFor(prices, provider, model) {
  const models = prices?.models || {}
  const providers = prices?.providers || {}
  const p = String(provider || '').trim().toLowerCase()
  const provKeys = Object.keys(providers)
  const provKey = provKeys.find((k) => k.toLowerCase() === p)
  const names = modelNames(model)
  let entry = null
  if (provKey) {
    for (const name of names) {
      const hit = providers[provKey]?.models?.[name] ?? providers[provKey]?.models?.[String(model || '').trim()]
      if (hit) {
        entry = hit
        break
      }
    }
  }
  if (!entry) {
    for (const name of names) {
      const hit = models[name] ?? models[String(model || '').trim()]
      if (hit) {
        entry = hit
        break
      }
    }
  }
  return entry || prices?.default || null
}

function isPeak(peak, atMs) {
  if (!peak || peak.enabled !== true) return false
  const effective = Number(peak.effectiveAtMs)
  if (Number.isFinite(effective) && atMs < effective) return false
  const windows = Array.isArray(peak.windows) && peak.windows.length ? peak.windows : [{ start: 1, end: 4 }, { start: 6, end: 10 }]
  const date = new Date(atMs)
  const hour = date.getUTCHours()
  const day = date.toISOString().slice(0, 10)
  if (Array.isArray(peak.holidays) && peak.holidays.includes(day)) return false
  return windows.some((w) => hour >= Number(w.start) && hour < Number(w.end))
}

const pricing = {
  providerPriceEntryFor(provider, model, prices) {
    const entry = entryFor(prices, provider, model)
    if (!entry || typeof entry !== 'object') return null
    const priced = Number.isFinite(Number(entry.cacheMiss)) && Number.isFinite(Number(entry.output))
    return {
      priced,
      billingMode: entry.peak && entry.offPeak ? 'deepseek-peak' : 'standard',
      entry,
      currency: 'USD',
    }
  },
  costOf(billable, entry, atMs, peak) {
    let tier = { ...entry }
    if (Array.isArray(entry.rateHistory)) {
      const row = entry.rateHistory.find((r) => !r.before || atMs < Date.parse(r.before))
      if (row) tier = { ...tier, ...row }
    }
    const onPeak = isPeak(peak, atMs)
    const applyWindow = (source) => {
      if (!source || typeof source !== 'object') return tier
      const rates = source.peak && source.offPeak ? (onPeak ? source.peak : source.offPeak) : source
      return rates && typeof rates === 'object' ? { ...tier, ...rates } : tier
    }
    tier = applyWindow(entry)
    const totalInput = num(billable.input) + num(billable.cacheRead) + num(billable.cacheWrite)
    if (entry.longContext && totalInput > num(entry.longContext.aboveInputTokens)) {
      const lc = entry.longContext
      tier = { ...tier, ...lc }
      const rates = onPeak ? lc.peak : lc.offPeak
      if (rates && typeof rates === 'object') tier = { ...tier, ...rates }
      delete tier.longContext
    }
    const million = (tokens, rate) => (num(tokens) * num(rate)) / 1_000_000
    return (
      million(billable.cacheRead, tier.cacheHit) +
      million(billable.input, tier.cacheMiss) +
      million(billable.cacheWrite, tier.cacheWrite ?? tier.cacheMiss) +
      million(billable.output, tier.output)
    )
  },
  usdFromCost(cost, currency, cny) {
    if (String(currency || '').toUpperCase() === 'CNY') return cost / (Number(cny) || 1)
    return cost
  },
}

const exchange = {
  fxRatesOf(config) {
    return { CNY: Number(config?.exchangeRate) || Number(SNAPSHOT.exchangeRate) || 6.6621 }
  },
}

let cachedModules = null

/** Pricing modules compatible with pricing-adapter.priceTokens. */
export function loadFallbackModules() {
  if (!cachedModules) cachedModules = { pricing, exchange }
  return cachedModules
}

/** Config object carrying the bundled prices/peak rules for priceTokens. */
export function fallbackPricingConfig() {
  return {
    currency: SNAPSHOT.currency || 'CNY',
    exchangeRate: Number(SNAPSHOT.exchangeRate) || 6.6621,
    peakEnabled: SNAPSHOT.peakEnabled === true,
    peakEffectiveAt: SNAPSHOT.peakEffectiveAt || '',
    peakWindows: SNAPSHOT.peakWindows || [],
    peakHolidays: SNAPSHOT.peakHolidays || [],
    prices: SNAPSHOT.prices,
    priceMatch: 'auto',
  }
}
