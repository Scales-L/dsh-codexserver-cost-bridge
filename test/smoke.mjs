/**
 * Smoke tests for dsh-codexserver-cost-bridge.
 *
 * Run with:  node test/smoke.mjs
 *
 * Uses the real installed dsh-cost-meter libraries (pricing.js, exchange-rates.js,
 * external-usage.js) from the current profile and a throw-away DSH home with
 * synthetic projection-cache files and a synthetic cost-meter ledger config.
 * Nothing under the real DSH home is read or written except those library files.
 */
import { promises as fs } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CodexCostBridge } from '../lib/bridge.js'
import { localDayKey, parseCodexUsage } from '../lib/usage.js'
import { loadPricingModules, priceTokens, resolveCostMeterDir } from '../lib/pricing-adapter.js'

// cost-meter's external-usage.js pulls in its store.js, which imports internal
// DSH packages ("@deepseek-ai/dsh-home-paths", "@deepseek-ai/dsh-credentials")
// that only exist inside the running DSH host. The snapshot parser never calls
// them, so stand them in when the real module is loaded in a plain Node test.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-home-paths') {
      return { url: 'data:text/javascript,' + encodeURIComponent("export function resolveDshHome(){return process.env.DSH_HOME || ''}"), shortCircuit: true }
    }
    if (specifier === '@deepseek-ai/dsh-credentials') {
      return { url: 'data:text/javascript,' + encodeURIComponent('export function credentialRef(){return null}'), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.join(here, '..')
const failures = []
let passed = 0

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`ok   ${name}`)
  } else {
    failures.push(name)
    console.log(`FAIL ${name}${detail !== undefined ? ' :: ' + detail : ''}`)
  }
}
function near(name, actual, expected, eps = 1e-9) {
  check(name, Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `expected ${expected} got ${actual}`)
}
function eqJson(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`)
}

/* ---------- real cost-meter library resolution ---------- */
const realDshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const realProfileDir = process.env.DSH_PROFILE_DIR || path.join(realDshHome, 'profiles', process.env.DSH_PROFILE || 'desktop')
const costMeterDir = resolveCostMeterDir({ dshHome: realDshHome, profileDir: realProfileDir })
check('dsh-cost-meter located', Boolean(costMeterDir), String(costMeterDir))
if (!costMeterDir) {
  console.error('dsh-cost-meter is required for this test')
  process.exit(1)
}
const { pricing } = await loadPricingModules(costMeterDir)
const external = await import(pathToFileURL(path.join(costMeterDir, 'lib', 'external-usage.js')).href)
const basePrices = JSON.parse(JSON.stringify(pricing.DEFAULT_PRICE_TABLE))
const FX = 7.1

function makeConfig(prices = basePrices) {
  return {
    currency: 'CNY',
    symbol: '¥',
    pricingCurrency: 'USD',
    exchangeRate: FX,
    fxRates: { USD: 1, CNY: FX },
    decimals: 4,
    peakEnabled: true,
    peakEffectiveAt: '2026-08-01T00:00:00Z',
    peakWindows: [
      { start: 1, end: 4 },
      { start: 6, end: 10 },
    ],
    peakHolidays: [],
    priceMatch: 'auto',
    priceOverrides: {},
    prices,
  }
}

/** Independent oracle: cost from cost-meter's own pricing primitives, bypassing our adapter. */
function oracleUsd(config, model, tokens, atMs, provider = 'deepseek') {
  const resolved = pricing.providerPriceEntryFor(provider, model, config.prices, {
    mode: config.priceMatch === 'exact' ? 'exact' : 'auto',
    overrides: config.priceOverrides,
  })
  if (!resolved || !resolved.priced) throw new Error('oracle: unpriced ' + model)
  const peak = {
    enabled: (resolved.billingMode === 'deepseek-peak' || resolved.billingMode === 'utc-peak') && config.peakEnabled === true,
    effectiveAtMs: Date.parse(config.peakEffectiveAt),
    windows: config.peakWindows,
    holidays: config.peakHolidays,
  }
  const cost = pricing.costOf(
    { input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite, reasoning: 0 },
    resolved.entry,
    atMs,
    peak,
  )
  return pricing.usdFromCost(cost, resolved.currency, config.fxRates.CNY)
}

const silent = { info() {}, warn() {}, error() {} }
const cleanup = []

async function makeRoot(tag) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `cost-bridge-${tag}-`))
  cleanup.push(root)
  const cacheDir = path.join(root, 'cache')
  await fs.mkdir(cacheDir, { recursive: true })
  return { root, cacheDir, ledgerPath: path.join(root, 'ledger.json'), snapshotPath: path.join(root, 'external_usage.json') }
}
async function writeLedger(ledgerPath, config) {
  // A changing `note` guarantees the file's size changes so the config reader reloads it.
  const note = Math.random().toString(36).slice(2)
  await fs.writeFile(ledgerPath, JSON.stringify({ version: 1, note, config }), 'utf8')
}
let clock = Date.now()
function nextMtime() {
  clock += 1000
  return new Date(clock)
}
async function writeSession(cacheDir, name, opts) {
  const o = {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    model: 'deepseek-flash',
    threadId: 'thread-1',
    dshSessionId: 'dsh-' + name,
    wrap: false,
    ...opts,
  }
  const usage = {
    consumed: {
      inputTokens: o.input,
      cacheReadTokens: o.cacheRead,
      cacheWriteTokens: o.cacheWrite,
      outputTokens: o.output,
      reasoningTokens: o.reasoning,
      totalTokens: o.input + o.cacheRead + o.cacheWrite + o.output,
    },
    turnConsumed: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    baseline: 'exact',
    turnId: 'turn-1',
    contextWindow: 996147,
    ...(o.model === null ? {} : { model: o.model }),
  }
  const val = {
    version: 1,
    threadId: o.threadId,
    dshSessionId: o.dshSessionId,
    turnId: 'turn-1',
    usage,
    compaction: { count: 0 },
  }
  const rows = { tavloCodex: o.wrap ? ['tavloCodex', { ver: 11, seq: 1, val }] : { ver: 11, seq: 1, val } }
  const file = path.join(cacheDir, name)
  const text =
    '{"version":11,"record":{"identity":{"formatVersion":1,"cwd":"D:\\\\deepseek插件\\\\bilibili-toy-game"},"rows":' +
    JSON.stringify(rows) +
    ',"meta":{"note":"' + 'x'.repeat(64) + '"}}}'
  await fs.writeFile(file, text, 'utf8')
  const t = nextMtime()
  await fs.utimes(file, t, t)
  return { file, mtimeMs: t.getTime(), text }
}
function makeBridge(env, extra = {}) {
  return new CodexCostBridge({
    dshHome: env.root,
    cacheDir: env.cacheDir,
    ledgerPath: env.ledgerPath,
    snapshotPath: env.snapshotPath,
    costMeterDir,
    importExisting: true,
    intervalMs: 60000,
    heartbeatMs: 60000,
    logger: silent,
    ...extra,
  })
}
async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}
function validateSnapshot(snapshot, config) {
  return external.parseExternalUsageSnapshot(snapshot, config, Date.now())
}

/* ---------- 1. pure parsing ---------- */
{
  const direct = await writeSession(await makeRoot('parse').then((e) => e.cacheDir), 'a.json', { input: 10, cacheRead: 20, cacheWrite: 3, output: 5, reasoning: 2 })
  const parsed = parseCodexUsage(direct.text)
  check('parse object-row projection', parsed !== null && parsed.consumed.input === 10 && parsed.consumed.cacheRead === 20 && parsed.consumed.cacheWrite === 3 && parsed.consumed.output === 5 && parsed.consumed.reasoning === 2)
  check('parse model + ids', parsed.model === 'deepseek-flash' && parsed.threadId === 'thread-1' && parsed.dshSessionId === 'dsh-a.json')
  check('parse total excludes reasoning', parsed.total === 38, String(parsed.total))
  check('parse ignores non-JSON / garbage', parseCodexUsage('not json') === null && parseCodexUsage('{"record":{"rows":{}}}') === null)
  check('localDayKey format', /^\d{4}-\d{2}-\d{2}$/.test(localDayKey(Date.now())))

  const wrapDir = (await makeRoot('parse-wrap')).cacheDir
  const wrapped = await writeSession(wrapDir, 'b.json', { input: 10, cacheRead: 20, output: 5, wrap: true })
  const parsedWrap = parseCodexUsage(wrapped.text)
  check('parse array-wrapped projection row', parsedWrap !== null && parsedWrap.total === 35)
  const zero = await writeSession(wrapDir, 'c.json', { input: 0 })
  check('zero usage is ignored', parseCodexUsage(zero.text) === null)
}

/* ---------- 2. live-style sync, idempotency, restart ---------- */
{
  const env = await makeRoot('main')
  let config = makeConfig()
  await writeLedger(env.ledgerPath, config)
  const today = localDayKey(Date.now())
  const b1 = makeBridge(env)

  // zero usage file: nothing is booked
  await writeSession(env.cacheDir, 'session-a.json', { dshSessionId: 'sess-a', model: null })
  let res = await b1.runOnce()
  eqJson('zero usage produces empty days', res.days, 0)
  let snap = await readJson(env.snapshotPath)
  eqJson('zero usage snapshot has our empty source', snap.sources, [{ source: 'Codex App Server', days: {} }])
  check('snapshot fetchedAt is ISO string', typeof snap.fetchedAt === 'string' && !Number.isNaN(Date.parse(snap.fetchedAt)))

  // first positive usage
  await writeSession(env.cacheDir, 'session-a.json', { dshSessionId: 'sess-a', input: 100, cacheRead: 1000, cacheWrite: 0, output: 50, reasoning: 0, model: 'deepseek-flash' })
  res = await b1.runOnce()
  check('import: one batch, one imported session', res.changedBatches === 1 && res.imported === 1, JSON.stringify(res))
  snap = await readJson(env.snapshotPath)
  const day1 = snap.sources[0].days[today]
  eqJson('import: day buckets', { input: day1.input, output: day1.output, cached: day1.cached, cacheWrite: day1.cacheWrite, reasoning: day1.reasoning, calls: day1.calls }, { input: 100, output: 50, cached: 1000, cacheWrite: 0, reasoning: 0, calls: 1 })
  const e1 = oracleUsd(config, 'deepseek-flash', { input: 100, output: 50, cacheRead: 1000, cacheWrite: 0 }, Date.now())
  near('import: cost matches cost-meter oracle', day1.costUsd, Math.round(e1 * 1e10) / 1e10, 2e-9)
  const parsed = validateSnapshot(snap, config)
  check('cost-meter parser accepts our snapshot', parsed !== null, JSON.stringify(parsed))
  if (parsed) {
    check('parsed: source name preserved', parsed.sources?.[0]?.source === 'Codex App Server' || parsed.sources?.[0]?.label === 'Codex App Server', JSON.stringify(parsed.sources?.[0]?.source))
    const parsedDay = parsed.sources?.[0]?.history?.find?.((h) => h.date === today) || parsed.sources?.[0]?.today
    check('parsed: cost-meter carries today tokens/cost', parsedDay && parsedDay.calls === 1, JSON.stringify(parsedDay))
    console.log('     parsed external snapshot keys:', Object.keys(parsed).join(','))
  }

  // idempotent second run
  const before = await fs.readFile(env.snapshotPath, 'utf8')
  res = await b1.runOnce()
  check('idempotent re-sync books nothing', res.changedBatches === 0, JSON.stringify(res))
  const after = await fs.readFile(env.snapshotPath, 'utf8')
  check('idempotent re-sync leaves snapshot byte-identical within heartbeat', before === after)

  // restart: state persisted, no recount
  const b2 = makeBridge(env)
  res = await b2.runOnce()
  check('restart does not recount', res.changedBatches === 0)
  snap = await readJson(env.snapshotPath)
  check('restart: calls still 1', snap.sources[0].days[today].calls === 1)

  // increment: only the delta is booked
  await writeSession(env.cacheDir, 'session-a.json', { dshSessionId: 'sess-a', input: 150, cacheRead: 1100, cacheWrite: 0, output: 80, reasoning: 10, model: 'deepseek-flash' })
  res = await b2.runOnce()
  check('increment: one batch', res.changedBatches === 1, JSON.stringify(res))
  snap = await readJson(env.snapshotPath)
  let d = snap.sources[0].days[today]
  eqJson('increment: buckets are deltas', { input: d.input, output: d.output, cached: d.cached, reasoning: d.reasoning, calls: d.calls }, { input: 150, output: 80, cached: 1100, reasoning: 10, calls: 2 })
  const e2 = oracleUsd(config, 'deepseek-flash', { input: 50, output: 30, cacheRead: 100, cacheWrite: 0 }, Date.now())
  near('increment: cost = previous + delta(no double reasoning)', d.costUsd, (Math.round(e1 * 1e10) / 1e10) + e2, 4e-9)

  // tracker reset (counters go backwards mid-thread): count the new counters as fresh usage
  await writeSession(env.cacheDir, 'session-a.json', { dshSessionId: 'sess-a', input: 20, cacheRead: 200, cacheWrite: 0, output: 10, reasoning: 0, model: 'deepseek-flash' })
  res = await b2.runOnce()
  check('reset: one batch', res.changedBatches === 1)
  snap = await readJson(env.snapshotPath)
  d = snap.sources[0].days[today]
  eqJson('reset: buckets add the fresh counters', { input: d.input, output: d.output, cached: d.cached, calls: d.calls }, { input: 170, output: 90, cached: 1300, calls: 3 })

  // thread switch with identical counters: a new native thread has its own
  // cumulative counter, so those counters are booked once as fresh usage and
  // stored as the new baseline.
  await writeSession(env.cacheDir, 'session-a.json', { dshSessionId: 'sess-a', threadId: 'thread-2', input: 20, cacheRead: 200, cacheWrite: 0, output: 10, reasoning: 0, model: 'deepseek-flash' })
  res = await b2.runOnce()
  check('thread switch books new thread counters once', res.changedBatches === 1, JSON.stringify(res))
  let state = await readJson(path.join(env.root, 'storages', 'codex-cost-bridge', 'state.json'))
  check('thread switch baseline stored', state.sessions['session-a.json'].threadId === 'thread-2')
  snap = await readJson(env.snapshotPath)
  d = snap.sources[0].days[today]
  eqJson('thread switch: full new-thread counters added', { input: d.input, output: d.output, cached: d.cached, calls: d.calls }, { input: 190, output: 100, cached: 1500, calls: 4 })

  // next increment on the new thread is diffed against the new baseline, not recounted
  await writeSession(env.cacheDir, 'session-a.json', { dshSessionId: 'sess-a', threadId: 'thread-2', input: 30, cacheRead: 300, cacheWrite: 0, output: 15, reasoning: 0, model: 'deepseek-flash' })
  res = await b2.runOnce()
  check('post-switch increment: one batch', res.changedBatches === 1)
  snap = await readJson(env.snapshotPath)
  d = snap.sources[0].days[today]
  eqJson('post-switch increment: only the diff is added', { input: d.input, output: d.output, cached: d.cached, calls: d.calls }, { input: 200, output: 105, cached: 1600, calls: 5 })

  /* unknown model -> pending -> flushed after the price table learns the model */
  await writeSession(env.cacheDir, 'session-b.json', { dshSessionId: 'sess-b', input: 40, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0, model: 'mystery-model' })
  res = await b2.runOnce()
  check('unknown model: parked as pending, nothing booked', res.changedBatches === 0 && res.pendingBatches === 1, JSON.stringify(res))
  check('unknown model listed in status.pendingModels', b2.status.pendingModels.includes('mystery-model'), JSON.stringify(b2.status.pendingModels))
  snap = await readJson(env.snapshotPath)
  check('unknown model: days unchanged', snap.sources[0].days[today].calls === 5)

  const config2 = makeConfig({ ...basePrices, models: { ...basePrices.models, 'mystery-model': JSON.parse(JSON.stringify(basePrices.models['deepseek-flash'])) } })
  await writeLedger(env.ledgerPath, config2)
  res = await b2.runOnce()
  check('pending flushed after price becomes available', res.changedBatches === 1 && res.pendingBatches === 0, JSON.stringify(res))
  snap = await readJson(env.snapshotPath)
  d = snap.sources[0].days[today]
  eqJson('pending flush: tokens booked once', { input: d.input, output: d.output, cached: d.cached, calls: d.calls }, { input: 240, output: 125, cached: 1600, calls: 6 })
  const eMystery = oracleUsd(config2, 'mystery-model', { input: 40, output: 20, cacheRead: 0, cacheWrite: 0 }, Date.now())
  const e3 = oracleUsd(config2, 'deepseek-flash', { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 }, Date.now())
  const eReset = oracleUsd(config, 'deepseek-flash', { input: 20, output: 10, cacheRead: 200, cacheWrite: 0 }, Date.now())
  const eSwitch = oracleUsd(config, 'deepseek-flash', { input: 20, output: 10, cacheRead: 200, cacheWrite: 0 }, Date.now())
  const expectedTotal = Math.round(e1 * 1e10) / 1e10 + e2 + eReset + eSwitch + e3 + eMystery
  near('cost: everything summed correctly', d.costUsd, expectedTotal, 8e-9)

  const parsedFinal = validateSnapshot(snap, config2)
  check('cost-meter parser accepts final snapshot', parsedFinal !== null)
  if (parsedFinal) console.log('     final combined:', JSON.stringify(parsedFinal.combined ?? parsedFinal.totals ?? null).slice(0, 240))

  /* priceTokens: reasoning never enters costOf */
  const nowT = Date.now()
  const t1 = priceTokens({ pricing, exchange: await import(pathToFileURL(path.join(costMeterDir, 'lib', 'exchange-rates.js')).href) }, config2, 'deepseek-flash', { input: 100, output: 50, cacheRead: 1000, cacheWrite: 0, reasoning: 0 }, nowT)
  const t2 = priceTokens({ pricing, exchange: {} }, config2, 'deepseek-flash', { input: 100, output: 50, cacheRead: 1000, cacheWrite: 0, reasoning: 99999 }, nowT)
  check('reasoning tokens do not change the price', t1 && t2 && Math.abs(t1.costUsd - t2.costUsd) < 1e-15)
  check('priceTokens rejects unknown model', priceTokens({ pricing, exchange: {} }, config, 'no-such-model-xyz', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, nowT) === null)
}

/* ---------- 3. importExisting=false ---------- */
{
  const env = await makeRoot('noimport')
  const config = makeConfig()
  await writeLedger(env.ledgerPath, config)
  const b = makeBridge(env, { importExisting: false })
  const today = localDayKey(Date.now())
  await writeSession(env.cacheDir, 'session-c.json', { input: 500, cacheRead: 500, output: 100 })
  let res = await b.runOnce()
  check('importExisting=false: existing usage is not booked', res.days === 0 && res.changedBatches === 0, JSON.stringify(res))
  await writeSession(env.cacheDir, 'session-c.json', { input: 600, cacheRead: 600, output: 120 })
  res = await b.runOnce()
  const snap = await readJson(env.snapshotPath)
  const d = snap.sources[0].days[today]
  eqJson('importExisting=false: only new increments booked', { input: d.input, output: d.output, cached: d.cached, calls: d.calls }, { input: 100, output: 20, cached: 100, calls: 1 })
}

/* ---------- 4. merging with foreign external-usage sources ---------- */
{
  const env = await makeRoot('merge')
  const config = makeConfig()
  await writeLedger(env.ledgerPath, config)
  const otherDay = localDayKey(Date.now() - 3 * 86400000)
  const other = { source: 'Other Collector', days: { [otherDay]: { input: 11, output: 7, cached: 3, calls: 2, costUsd: 0.0123 } } }
  await fs.writeFile(env.snapshotPath, JSON.stringify({ fetchedAt: new Date().toISOString(), sources: [other] }), 'utf8')
  const b = makeBridge(env)
  await writeSession(env.cacheDir, 'session-d.json', { input: 10, output: 5, cacheRead: 0, model: 'deepseek-flash' })
  let res = await b.runOnce()
  let snap = await readJson(env.snapshotPath)
  check('merge: foreign source preserved first', snap.sources.length === 2 && snap.sources[0].source === 'Other Collector' && JSON.stringify(snap.sources[0]) === JSON.stringify(other))
  check('merge: our source appended', snap.sources[1].source === 'Codex App Server')
  const parsed = validateSnapshot(snap, config)
  check('merge: cost-meter accepts merged snapshot', parsed !== null, JSON.stringify(parsed))
  // second source disappears from foreign list -> we must not duplicate our own entry
  res = await b.runOnce()
  snap = await readJson(env.snapshotPath)
  check('merge: no duplicate own source on re-sync', snap.sources.filter((s) => s.source === 'Codex App Server').length === 1 && snap.sources.length === 2)
  // stale foreign snapshot timestamp does not stop us: fetchedAt is always refreshed
  check('merge: fetchedAt refreshed', Math.abs(Date.now() - Date.parse(snap.fetchedAt)) < 5000)
}

/* ---------- 5. corrupt state fails safe ---------- */
{
  const env = await makeRoot('corrupt')
  const config = makeConfig()
  await writeLedger(env.ledgerPath, config)
  const b = makeBridge(env)
  await writeSession(env.cacheDir, 'session-e.json', { input: 10, output: 5 })
  await b.runOnce()
  const statePath = path.join(env.root, 'storages', 'codex-cost-bridge', 'state.json')
  await fs.writeFile(statePath, '{ broken json', 'utf8')
  const snapBefore = await fs.readFile(env.snapshotPath, 'utf8')
  const b2 = makeBridge(env)
  let error = null
  try {
    await b2.runOnce()
  } catch (err) {
    error = err
  }
  check('corrupt state: run rejects with double-count warning', Boolean(error) && /double counted/.test(String(error.message)), String(error?.message))
  const snapAfter = await fs.readFile(env.snapshotPath, 'utf8')
  check('corrupt state: snapshot untouched', snapBefore === snapAfter)
}

/* ---------- 6. source name and day limit ---------- */
{
  const env = await makeRoot('name')
  const config = makeConfig()
  await writeLedger(env.ledgerPath, config)
  const b = makeBridge(env, { source: 'My Codex' })
  await writeSession(env.cacheDir, 'session-f.json', { input: 1, output: 1 })
  await b.runOnce()
  const snap = await readJson(env.snapshotPath)
  check('custom source name used', snap.sources[0].source === 'My Codex')
  check('snapshot stays far below cost-meter 512KiB limit', Buffer.byteLength(JSON.stringify(snap)) < 512 * 1024)
}

/* ---------- wrap up ---------- */
for (const dir of cleanup) {
  try {
    await fs.rm(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('failed: ' + failures.join(' | '))
  process.exit(1)
}
check('plugin entry exports apply()', typeof (await import(pathToFileURL(path.join(pluginRoot, 'index.js')).href)).apply === 'function')
