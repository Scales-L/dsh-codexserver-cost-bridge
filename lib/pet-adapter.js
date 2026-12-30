/**
 * dsh-pet adapter (host side).
 *
 * dsh-pet (>= 0.4.15) exposes a Cordis service `petApi7340` with
 * `balance.register(def)`. Balance providers are keyed by the DSH model
 * provider id; its default "follow" mode therefore looks up `codex` when the
 * current session runs on the Codex provider — a provider dsh-pet does not
 * ship, so the pet answered "当前服务商暂不支持余额查询".
 *
 * This module registers `codex` and renders the bridge's own ledger
 * (state.json: days + sessions) as a dsh-pet `custom` balance: three tappable
 * pages (今日 / 本月 / 累计) with the same amounts that are written to
 * dsh-cost-meter's external-usage snapshot. It never writes to dsh-pet's files
 * and never talks to the network; if dsh-pet is absent or its API changes we
 * just keep retrying quietly and the cost-meter sync keeps working.
 */
import { readFileSync } from 'node:fs'
import { loadPricingModules } from './pricing-adapter.js'
import { localDayKey, toCount } from './usage.js'

export const PET_SERVICE = 'petApi7340'
export const PET_PROVIDER_ID = 'codex'
export const PET_PROVIDER_NAME = 'Codex 用量（本地记账）'
export const PET_RETRY_MS = 2000

const CURRENCY_SYMBOLS = { CNY: '¥', USD: '$', EUR: '€' }
const SUPPORTED_CURRENCIES = ['CNY', 'USD', 'EUR']

/** 139.7M / 1.5K / 2.5B — same compact style the Codex plugin uses in the session footer. */
export function formatTokens(value) {
  const n = toCount(value)
  if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(n)
}

/** Total billable tokens of one day bucket (reasoning is a subset of output). */
export function tokenTotal(row) {
  if (!row) return 0
  return toCount(row.input) + toCount(row.output) + toCount(row.cached) + toCount(row.cacheWrite)
}

/** Cache-hit share of prompt tokens: cached / (uncached input + cached). */
export function cacheHit(row) {
  const denom = toCount(row?.input) + toCount(row?.cached)
  if (denom <= 0) return null
  return (toCount(row?.cached) / denom) * 100
}

/**
 * Resolve how a USD amount should be shown, mirroring cost-meter: its
 * `currency` picks the display currency and its fx table (or the legacy
 * `exchangeRate` for CNY) converts from USD.
 */
export function makeDisplayConfig(config, rates) {
  const raw = config && typeof config === 'object' ? config : {}
  const currency = SUPPORTED_CURRENCIES.includes(raw.currency) ? raw.currency : 'USD'
  let rate = currency === 'USD' ? 1 : NaN
  if (!Number.isFinite(rate) && rates && Number.isFinite(Number(rates[currency]))) rate = Number(rates[currency])
  if (!Number.isFinite(rate) && currency === 'CNY' && Number.isFinite(Number(raw.exchangeRate))) rate = Number(raw.exchangeRate)
  if (!Number.isFinite(rate) || rate <= 0) rate = 1
  return { currency, rate, symbol: CURRENCY_SYMBOLS[currency] || '' }
}

/** Format a USD cost in the resolved display currency (2–4 decimals depending on size). */
export function formatMoney(usd, display) {
  const n = Number(usd)
  const amount = (Number.isFinite(n) && n > 0 ? n : 0) * (display?.rate > 0 ? display.rate : 1)
  let text
  if (amount >= 1) text = amount.toFixed(2)
  else if (amount >= 0.01) text = amount.toFixed(3)
  else if (amount > 0) text = amount.toFixed(4)
  else text = '0.00'
  return `${display?.symbol || ''}${text}`
}

/**
 * Fold the bridge's day buckets into 今日 / 本月 / 累计 totals. Pure; never
 * mutates the state. `nowMs` decides which local day is "today".
 */
export function summarizeLedger(state, nowMs = Date.now()) {
  const days = state && state.days && typeof state.days === 'object' ? state.days : {}
  const todayKey = localDayKey(nowMs)
  const monthPrefix = todayKey.slice(0, 8) // YYYY-MM-
  const bucket = () => ({ input: 0, output: 0, cached: 0, cacheWrite: 0, calls: 0, costUsd: 0 })
  const fold = (target, row) => {
    for (const key of ['input', 'output', 'cached', 'cacheWrite', 'calls']) target[key] += toCount(row?.[key])
    const cost = Number(row?.costUsd)
    if (Number.isFinite(cost) && cost > 0) target.costUsd += cost
  }
  const today = bucket()
  const month = bucket()
  const total = bucket()
  let monthDays = 0
  let activeDays = 0
  for (const key of Object.keys(days).sort()) {
    const row = days[key]
    if (!row || typeof row !== 'object') continue
    if (tokenTotal(row) <= 0 && toCount(row.calls) <= 0) continue
    activeDays += 1
    fold(total, row)
    if (key === todayKey) fold(today, row)
    if (key.startsWith(monthPrefix)) {
      fold(month, row)
      monthDays += 1
    }
  }
  const sessions = state && state.sessions && typeof state.sessions === 'object' ? Object.keys(state.sessions).length : 0
  const pending = Array.isArray(state?.pending) ? state.pending.length : 0
  return { todayKey, today, month, total, monthDays, activeDays, sessions, pending }
}

function textLine(text, color, size) {
  return {
    tag: 'span',
    style: { fontSize: size, color, lineHeight: '15px', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
    text,
  }
}

function customView(title, main, line1, line2) {
  return {
    tag: 'div',
    style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1px', minWidth: '128px' },
    children: [
      { tag: 'span', style: { fontSize: '10px', color: '#6b7280', letterSpacing: '0.2px', whiteSpace: 'nowrap' }, text: title },
      {
        tag: 'strong',
        style: { fontSize: '21px', fontWeight: '700', lineHeight: '25px', color: '#111827', fontVariantNumeric: 'tabular-nums' },
        text: main,
      },
      textLine(line1, '#374151', '11px'),
      textLine(line2, '#6b7280', '11px'),
    ],
  }
}

function hitText(row) {
  const hit = cacheHit(row)
  return hit === null ? '—' : hit.toFixed(1) + '%'
}

/**
 * Build the three dsh-pet custom views. Every node stays inside dsh-pet's
 * CUSTOM_TAGS / CUSTOM_STYLE_KEYS / CUSTOM_LIMITS whitelist (max 4 views,
 * max 200 nodes, max text 120, max style value 64).
 */
export function buildPetViews(summary, display) {
  const { today, month, total } = summary
  const todayCalls = toCount(today.calls)
  const monthCalls = toCount(month.calls)
  return [
    customView(
      'Codex · 今日用量',
      formatMoney(today.costUsd, display),
      `${formatTokens(tokenTotal(today))} tok · 缓存 ${hitText(today)}`,
      todayCalls > 0 ? `${todayCalls} 次观测` : '今日暂无记录',
    ),
    customView(
      'Codex · 本月用量',
      formatMoney(month.costUsd, display),
      `${formatTokens(tokenTotal(month))} tok · 缓存 ${hitText(month)}`,
      summary.monthDays > 0 ? `${summary.monthDays} 天有记录 · ${monthCalls} 次观测` : '本月暂无记录',
    ),
    customView(
      'Codex · 累计用量',
      formatMoney(total.costUsd, display),
      `${formatTokens(tokenTotal(total))} tok · 缓存 ${hitText(total)}`,
      `${summary.sessions} 个会话 · ${summary.activeDays} 天有记录`,
    ),
  ]
}

/**
 * Build the BalanceProvider definition registered with dsh-pet. No `credential`
 * field on purpose: dsh-pet only passes API keys / account lookups to providers
 * that declare one, and this provider reads local files only.
 */
export function createCodexUsageProvider({ statePath, ledgerPath, readConfig, costMeterDir = '', now = () => Date.now() } = {}) {
  if (!statePath) throw new Error('createCodexUsageProvider requires statePath')

  const readState = async () => {
    let raw
    try {
      raw = readFileSync(statePath, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
    try {
      return JSON.parse(raw)
    } catch {
      throw new Error(`Codex 记账状态文件不是合法 JSON：${statePath}`)
    }
  }

  return {
    id: PET_PROVIDER_ID,
    name: PET_PROVIDER_NAME,
    timeoutMs: 3000,
    async fetch({ provider } = {}) {
      const id = typeof provider === 'string' && provider ? provider : PET_PROVIDER_ID
      const state = await readState()
      let config = null
      try {
        config = typeof readConfig === 'function' ? readConfig() : null
      } catch {
        config = null
      }
      let rates = null
      try {
        if (costMeterDir) {
          const modules = await loadPricingModules(costMeterDir)
          rates = modules.exchange?.fxRatesOf?.(config || {}) ?? null
        }
      } catch {
        rates = null
      }
      const display = makeDisplayConfig(config, rates)
      const summary = summarizeLedger(state || {}, now())
      return { ok: true, provider: id, shape: 'custom', data: { views: buildPetViews(summary, display) } }
    },
  }
}

/**
 * Wait for dsh-pet's `petApi7340` service (plugin load order is not guaranteed)
 * and register the Codex usage provider once. Returns a dispose handle; calling
 * it removes the provider and stops waiting.
 */
export function mountPetBalance(ctx, options = {}) {
  if (options.enabled === false) {
    return { dispose() {}, provider: null, get registered() { return false } }
  }
  const logger = options.logger || {}
  const retryMs = Math.max(10, Number(options.retryMs) || PET_RETRY_MS)
  const provider = createCodexUsageProvider(options)
  let unregister = null
  let timer = null
  let disposed = false
  let warned = false

  const getService = () => {
    try {
      if (typeof ctx?.get === 'function') {
        const api = ctx.get(PET_SERVICE, false)
        if (api) return api
      }
    } catch {
      /* service not present yet (or ctx without get in tests) */
    }
    try {
      return ctx?.[PET_SERVICE] || null
    } catch {
      return null
    }
  }

  const stopWaiting = () => {
    if (timer) clearInterval(timer)
    timer = null
  }

  const tryRegister = () => {
    if (disposed || unregister) return true
    const api = getService()
    const target = api && api.balance && api.balance.register
    if (typeof target !== 'function') return false
    try {
      const off = target.call(api.balance, provider)
      unregister = typeof off === 'function' ? off : () => {}
      stopWaiting()
      logger.info?.(`[codex-cost-bridge] dsh-pet: registered balance provider "${PET_PROVIDER_ID}"`)
      return true
    } catch (err) {
      // Duplicate id (another owner or a stale registration) or invalid def:
      // keep the bridge alive and try again on the next tick; log once.
      if (!warned) {
        warned = true
        logger.warn?.(`[codex-cost-bridge] dsh-pet: could not register provider "${PET_PROVIDER_ID}" yet: ${err?.message || err}`)
      }
      return false
    }
  }

  if (!tryRegister()) {
    timer = setInterval(tryRegister, retryMs)
    timer.unref?.()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    stopWaiting()
    if (unregister) {
      try {
        unregister()
      } catch {
        /* ignore */
      }
      unregister = null
    }
  }

  return {
    provider,
    dispose,
    get registered() {
      return Boolean(unregister)
    },
  }
}
