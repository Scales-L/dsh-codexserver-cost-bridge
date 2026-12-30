/**
 * dsh-pet adapter smoke tests: formatting, ledger folding, provider fetch,
 * registration lifecycle, and (when dsh-pet is installed) the real contract
 * validator and balance parser taken from the installed dsh-pet sources.
 *
 *   node test/pet-smoke.mjs
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildPetViews,
  cacheHit,
  createCodexUsageProvider,
  formatMoney,
  formatTokens,
  makeDisplayConfig,
  mountPetBalance,
  PET_PROVIDER_ID,
  PET_PROVIDER_NAME,
  PET_SERVICE,
  summarizeLedger,
  tokenTotal,
} from '../lib/pet-adapter.js'
import { resolveCostMeterDir } from '../lib/pricing-adapter.js'

let passed = 0
const failures = []
const notes = []
function check(label, cond) {
  if (cond) passed += 1
  else failures.push(label)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const root = mkdtempSync(path.join(tmpdir(), 'codex-cost-bridge-pet-'))
try {
  // ---- 1. formatting helpers -------------------------------------------------
  check('formatTokens 0', formatTokens(0) === '0')
  check('formatTokens 999', formatTokens(999) === '999')
  check('formatTokens 1500', formatTokens(1500) === '1.5K')
  check('formatTokens 139653352', formatTokens(139653352) === '139.7M')
  check('formatTokens 2500000000', formatTokens(2500000000) === '2.5B')
  check('formatTokens 1000000000', formatTokens(1000000000) === '1B')
  check('formatTokens garbage', formatTokens('oops') === '0')
  check('formatTokens negative', formatTokens(-50) === '0')

  const row = { input: 100, cached: 900, output: 50, cacheWrite: 0, reasoning: 20 }
  check('tokenTotal sums uncached/cached/cacheWrite/output', tokenTotal(row) === 1050)
  check('tokenTotal null', tokenTotal(null) === 0)
  check('cacheHit 90%', cacheHit(row) === 90)
  check('cacheHit empty -> null', cacheHit({ input: 0, cached: 0 }) === null)

  // ---- 2. summarizeLedger ----------------------------------------------------
  const now = new Date(2026, 11, 30, 15, 0, 0).getTime()
  const state = {
    sessions: {
      a: { input: 1 },
      b: { input: 2 },
      c: { input: 3 },
    },
    days: {
      '2026-12-30': { input: 1000000, output: 500000, cached: 99000000, cacheWrite: 0, reasoning: 100000, calls: 3, costUsd: 2.0 },
      '2026-12-05': { input: 2000000, output: 800000, cached: 150000000, cacheWrite: 10, reasoning: 200000, calls: 4, costUsd: 3.5 },
      '2026-11-20': { input: 3000000, output: 900000, cached: 210000000, cacheWrite: 0, reasoning: 0, calls: 5, costUsd: 4.25 },
      '2026-12-01': { input: 0, output: 0, cached: 0, cacheWrite: 0, calls: 0, costUsd: 0 },
    },
    pending: [{ threadId: 't', model: 'm' }],
  }
  const sum = summarizeLedger(state, now)
  check('today key uses local day', sum.todayKey === '2026-12-30')
  check('today tokens', tokenTotal(sum.today) === 100500000)
  check('today cost', Math.abs(sum.today.costUsd - 2.0) < 1e-9)
  check('today calls', sum.today.calls === 3)
  check('month tokens', tokenTotal(sum.month) === 253300010)
  check('month cost', Math.abs(sum.month.costUsd - 5.5) < 1e-9)
  check('month days with usage', sum.monthDays === 2)
  check('month calls', sum.month.calls === 7)
  check('total cost', Math.abs(sum.total.costUsd - 9.75) < 1e-9)
  check('active days', sum.activeDays === 3)
  check('sessions counted', sum.sessions === 3)
  check('pending counted', sum.pending === 1)
  check('summarize tolerates empty state', summarizeLedger({}, now).today.costUsd === 0 && summarizeLedger(null, now).activeDays === 0)
  check('summarize does not mutate input', state.days['2026-12-30'].calls === 3)

  // ---- 3. display currency ---------------------------------------------------
  const cny = makeDisplayConfig({ currency: 'CNY', exchangeRate: 6.5 })
  check('CNY currency + rate', cny.currency === 'CNY' && cny.rate === 6.5 && cny.symbol === '¥')
  check('CNY from fx rates table', makeDisplayConfig({ currency: 'CNY', exchangeRate: 1 }, { CNY: 7.1 }).rate === 7.1)
  check('USD ignores exchangeRate', makeDisplayConfig({ currency: 'USD', exchangeRate: 6.5 }).rate === 1)
  check('EUR from fx rates', makeDisplayConfig({ currency: 'EUR' }, { EUR: 0.9 }).rate === 0.9 && makeDisplayConfig({ currency: 'EUR' }).symbol === '€')
  check('unsupported currency falls back to USD', makeDisplayConfig({ currency: 'XYZ' }).currency === 'USD')
  check('empty config falls back to USD', makeDisplayConfig(null).currency === 'USD')
  check('formatMoney CNY 2.5', formatMoney(2.5, { symbol: '¥', rate: 6.5 }) === '¥16.25')
  check('formatMoney zero', formatMoney(0, { symbol: '¥', rate: 6.5 }) === '¥0.00')
  check('formatMoney tiny', formatMoney(0.002, { symbol: '¥', rate: 6.5 }) === '¥0.013')
  check('formatMoney USD', formatMoney(2.5, { symbol: '$', rate: 1 }) === '$2.50')

  // ---- 4. views stay inside dsh-pet custom-node whitelist --------------------
  const views = buildPetViews(sum, cny)
  check('three views', views.length === 3)
  check('today view main amount', views[0].children[1].text === '¥13.00')
  check('today view line 1', views[0].children[2].text === '100.5M tok · 缓存 99.0%')
  check('today view line 2', views[0].children[3].text === '3 次观测')
  const emptySum = summarizeLedger({}, now)
  const emptyViews = buildPetViews(emptySum, cny)
  check('empty today view', emptyViews[0].children[2].text === '0 tok · 缓存 —' && emptyViews[0].children[3].text === '今日暂无记录')
  check('empty month view', emptyViews[1].children[3].text === '本月暂无记录')
  check('views text/structure within whitelist', (() => {
    const tags = new Set(['div', 'span', 'i', 'b', 'strong', 'em', 'img'])
    const keys = new Set(['display', 'flexDirection', 'alignItems', 'justifyContent', 'gap', 'minWidth', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'color', 'whiteSpace', 'fontVariantNumeric'])
    let nodes = 0
    const walk = (n, depth) => {
      nodes += 1
      if (depth >= 6 || !tags.has(n.tag) || (n.children && n.children.length > 24)) return false
      if (typeof n.text === 'string' && n.text.length > 120) return false
      for (const [k, v] of Object.entries(n.style || {})) {
        if (!keys.has(k) || String(v).length > 64) return false
      }
      return (n.children || []).every((c) => walk(c, depth + 1))
    }
    return views.every((v) => walk(v, 0)) && nodes <= 200
  })())

  // ---- 5. provider fetch end-to-end (file → fetch) ---------------------------
  const statePath = path.join(root, 'state.json')
  writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      sessions: { s1: {}, s2: {} },
      days: {
        '2026-12-30': { input: 1000000, output: 500000, cached: 99000000, cacheWrite: 0, calls: 3, costUsd: 2.0 },
        '2026-12-05': { input: 2000000, output: 800000, cached: 150000000, cacheWrite: 0, calls: 4, costUsd: 3.5 },
      },
    }),
  )
  const dshHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || tmpdir(), '.dsh')
  const profileDir = process.env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop')
  const realCostMeter = resolveCostMeterDir({ dshHome, profileDir })
  const nowFn = () => now

  const provider = createCodexUsageProvider({ statePath, ledgerPath: path.join(root, 'ledger.json'), costMeterDir: realCostMeter || '', readConfig: () => ({ currency: 'CNY', exchangeRate: 1, fxRates: { USD: 1, CNY: 7.1 } }), now: nowFn })
  check('provider id is codex', provider.id === PET_PROVIDER_ID && provider.id === 'codex')
  check('provider has a name and no credential', provider.name === PET_PROVIDER_NAME && provider.credential === undefined && provider.timeoutMs === 3000)
  const fetched = await provider.fetch({ provider: 'codex', key: '' })
  check('fetch ok + custom shape', fetched.ok === true && fetched.provider === 'codex' && fetched.shape === 'custom' && Array.isArray(fetched.data.views))
  check('fetch uses cost-meter fx ratesOf when available', realCostMeter ? fetched.data.views[0].children[1].text === '¥2.00' : true)
  if (realCostMeter) notes.push('cost-meter found: real fxRatesOf used (exchangeRate override → ¥2.00)')
  else notes.push('cost-meter not found under profile node_modules: fx fallback path tested only')

  const fallbackProvider = createCodexUsageProvider({ statePath, readConfig: () => ({ currency: 'CNY', exchangeRate: 6.5 }), now: nowFn })
  const fallbackFetched = await fallbackProvider.fetch()
  check('fetch falls back to config.exchangeRate without cost-meter', fallbackFetched.data.views[0].children[1].text === '¥13.00')
  check('fetch defaults provider id when ctx omits it', fallbackFetched.provider === 'codex')

  const brokenConfigProvider = createCodexUsageProvider({ statePath, readConfig: () => { throw new Error('no ledger') }, now: nowFn })
  check('fetch survives unreadable ledger config (USD)', (await brokenConfigProvider.fetch()).data.views[0].children[1].text === '$2.00')

  const missingProvider = createCodexUsageProvider({ statePath: path.join(root, 'missing-state.json'), readConfig: () => ({ currency: 'USD' }), now: nowFn })
  const missingFetched = await missingProvider.fetch()
  check('missing state -> empty but ok', missingFetched.ok === true && missingFetched.data.views[0].children[3].text === '今日暂无记录' && missingFetched.data.views[2].children[3].text === '0 个会话 · 0 天有记录')

  const corruptPath = path.join(root, 'corrupt-state.json')
  writeFileSync(corruptPath, '{not json')
  const corruptProvider = createCodexUsageProvider({ statePath: corruptPath, readConfig: () => null, now: nowFn })
  let corruptMessage = ''
  try { await corruptProvider.fetch() } catch (err) { corruptMessage = String(err?.message || err) }
  check('corrupt state -> explicit error for dsh-pet', corruptMessage.includes('Codex 记账状态文件不是合法 JSON'))

  // ---- 6. mount lifecycle with a fake petApi7340 -----------------------------
  const makeBalanceApi = () => {
    const calls = { register: 0, unregister: 0, ids: [] }
    const api = {
      balance: {
        register(def) {
          calls.register += 1
          calls.ids.push(def.id)
          return () => { calls.unregister += 1 }
        },
      },
    }
    return { api, calls }
  }

  {
    const { api, calls } = makeBalanceApi()
    const ctx = { get(name) { return name === PET_SERVICE ? api : undefined } }
    const mount = mountPetBalance(ctx, { statePath, readConfig: () => ({ currency: 'USD' }), retryMs: 15, now: nowFn })
    check('immediate registration', mount.registered === true && calls.register === 1 && calls.ids[0] === 'codex')
    mount.dispose()
    mount.dispose()
    check('dispose unregisters exactly once', calls.unregister === 1 && mount.registered === false)
  }
  {
    const { api, calls } = makeBalanceApi()
    let current = null
    const ctx = { get(name) { return name === PET_SERVICE ? current : undefined } }
    const mount = mountPetBalance(ctx, { statePath, readConfig: () => ({ currency: 'USD' }), retryMs: 15, now: nowFn })
    check('waits while dsh-pet is absent', mount.registered === false && calls.register === 0)
    await sleep(40)
    current = api
    await sleep(90)
    check('registers on a later tick', mount.registered === true && calls.register === 1)
    mount.dispose()
    check('late dispose unregisters', calls.unregister === 1)
  }
  {
    const { api, calls } = makeBalanceApi()
    const ctx = { get(name) { return name === PET_SERVICE ? api : undefined } }
    const mount = mountPetBalance(ctx, { enabled: false, statePath, readConfig: () => null, retryMs: 15 })
    await sleep(40)
    check('disabled mount never registers', mount.registered === false && mount.provider === null && calls.register === 0)
    mount.dispose()
  }
  {
    const warnings = []
    const ctx = { get(name) { return name === PET_SERVICE ? { balance: { register() { throw new Error('duplicate') } } } : undefined } }
    const mount = mountPetBalance(ctx, { statePath, readConfig: () => null, retryMs: 15, logger: { warn: (m) => warnings.push(m), info() {} } })
    await sleep(70)
    check('duplicate registration warns once and stays alive', mount.registered === false && warnings.length === 1 && warnings[0].includes('could not register'))
    mount.dispose()
  }

  // ---- 7. real dsh-pet contract + parser (when installed) -------------------
  const petDir = path.join(profileDir, 'node_modules', 'dsh-pet')
  const petParse = path.join(petDir, 'src', 'shared', 'balance', 'parse.ts')
  const petHostTypes = path.join(petDir, 'src', 'host', 'balance', 'types.ts')
  if (existsSync(petParse) && existsSync(petHostTypes)) {
    const sharedDir = path.join(root, 'pet-shared')
    const hostDir = path.join(root, 'pet-host')
    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(hostDir, { recursive: true })
    copyFileSync(petParse, path.join(sharedDir, 'parse.ts'))
    copyFileSync(path.join(petDir, 'src', 'shared', 'balance', 'types.ts'), path.join(sharedDir, 'types.ts'))
    copyFileSync(petHostTypes, path.join(hostDir, 'types.ts'))

    // Node's type stripping refuses node_modules, so load the copied sources.
    const parseMod = await import(pathToFileURL(path.join(sharedDir, 'parse.ts')).href)
    const hostTypes = await import(pathToFileURL(path.join(hostDir, 'types.ts')).href)

    let valid = true
    try { hostTypes.validateBalanceProvider(provider) } catch { valid = false }
    check('real dsh-pet validateBalanceProvider accepts provider', valid)
    let rejected = false
    try { hostTypes.validateBalanceProvider({ id: 'Bad Id', name: '', fetch: 1 }) } catch { rejected = true }
    check('real validator still rejects an invalid provider (sanity)', rejected)

    const parsed = parseMod.toBalanceState(fetched)
    check('real dsh-pet toBalanceState accepts fetch result', Boolean(parsed) && parsed.ok === true && parsed.shape === 'custom' && parsed.provider === 'codex')
    check('real parser keeps all three pages', Boolean(parsed?.custom?.views?.length === 3))
    check('real parser keeps text unchanged', parsed?.custom?.views?.[0]?.children?.[1]?.text === fetched.data.views[0].children[1].text)

    const merged = parseMod.toBalanceState({ ...fetched, provider: 'codex' })
    check('parsed main amount is the budget figure', merged?.custom?.views?.[0]?.children?.[1]?.text === '¥2.00' || realCostMeter === null)
    let petVersion = '?'
    try { petVersion = JSON.parse(readFileSync(path.join(petDir, 'package.json'), 'utf8')).version } catch { /* keep ? */ }
    notes.push(`dsh-pet ${petVersion} installed: contract + parser verified against real sources`)
  } else {
    notes.push('dsh-pet not installed under profile node_modules: real contract/parser checks skipped')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`pet-smoke: ${passed} passed, ${failures.length} failed`)
for (const n of notes) console.log('note: ' + n)
if (failures.length) {
  console.error('FAILED:\n - ' + failures.join('\n - '))
  process.exit(1)
}
