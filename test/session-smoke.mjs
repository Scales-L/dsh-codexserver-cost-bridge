/**
 * Smoke tests for the per-conversation "Codex 用量" view (state v2 + HTTP route).
 *
 * Run with:  node test/session-smoke.mjs
 *
 * Uses a throw-away DSH home with synthetic projection-cache files and a
 * synthetic cost-meter ledger config; only the installed cost-meter libraries
 * are read from the real DSH home.
 */
import { promises as fs } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CodexCostBridge } from '../lib/bridge.js'
import { localDayKey, normalizeState, parseCodexUsage, SESSION_ROUTE } from '../lib/usage.js'
import { loadPricingModules, resolveCostMeterDir } from '../lib/pricing-adapter.js'
import { createSessionHandler, mountSessionView } from '../lib/session-view.js'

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

const realDshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const realProfileDir = process.env.DSH_PROFILE_DIR || path.join(realDshHome, 'profiles', process.env.DSH_PROFILE || 'desktop')
const costMeterDir = resolveCostMeterDir({ dshHome: realDshHome, profileDir: realProfileDir })
check('dsh-cost-meter located', Boolean(costMeterDir), String(costMeterDir))
if (!costMeterDir) process.exit(1)
const { pricing } = await loadPricingModules(costMeterDir)
const external = await import(pathToFileURL(path.join(costMeterDir, 'lib', 'external-usage.js')).href)
const FX = 7.1
const basePrices = JSON.parse(JSON.stringify(pricing.DEFAULT_PRICE_TABLE))

function makeConfig() {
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
    prices: basePrices,
  }
}

const silent = { info() {}, warn() {}, error() {} }
const cleanup = []
async function makeRoot(tag) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `cost-bridge-session-${tag}-`))
  cleanup.push(root)
  const cacheDir = path.join(root, 'cache')
  await fs.mkdir(cacheDir, { recursive: true })
  return { root, cacheDir, ledgerPath: path.join(root, 'ledger.json'), snapshotPath: path.join(root, 'external_usage.json') }
}
async function writeLedger(ledgerPath, config) {
  await fs.writeFile(ledgerPath, JSON.stringify({ version: 1, note: Math.random().toString(36).slice(2), config }), 'utf8')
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
    last: null,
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
    ...(o.last ? { last: o.last } : {}),
    ...(o.model === null ? {} : { model: o.model }),
  }
  const val = { version: 1, threadId: o.threadId, dshSessionId: o.dshSessionId, turnId: 'turn-1', usage, compaction: { count: 0 } }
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
function makeBridge(env) {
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
  })
}
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))

/* ---------- 1. pure parsing + v1 -> v2 migration ---------- */
{
  const dir = (await makeRoot('parse')).cacheDir
  const w = await writeSession(dir, 'x.json', {
    input: 10,
    cacheRead: 20,
    output: 5,
    reasoning: 3,
    last: { inputTokens: 8, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 60, reasoningTokens: 7, totalTokens: 968 },
  })
  const parsed = parseCodexUsage(w.text)
  check('parse: last snapshot carried', parsed && parsed.last && parsed.last.input === 8 && parsed.last.cacheRead === 900 && parsed.last.output === 60 && parsed.last.total === 968, JSON.stringify(parsed && parsed.last))
  check('parse: contextUsed = last.total', parsed.contextUsed === 968 && parsed.contextWindow === 996147, String(parsed.contextUsed))
  const noLast = await writeSession(dir, 'y.json', { input: 10 })
  check('parse: no last → contextUsed 0', parseCodexUsage(noLast.text).contextUsed === 0)

  const v1 = {
    version: 1,
    sessions: {
      'session-old.json': { threadId: 't', dshSessionId: 'session-old', model: 'deepseek-flash', input: 5, output: 1, cacheRead: 9, cacheWrite: 0, reasoning: 0, imported: true, threadMs: 1 },
    },
    days: { '2026-12-29': { input: 5, output: 1, cached: 9, cacheWrite: 0, reasoning: 0, calls: 1, costUsd: 0.1 } },
    pending: [],
  }
  const n = normalizeState(v1)
  check('migrate: version becomes 2', n.version === 2)
  check('migrate: old session gets empty per-session days', n.sessions['session-old.json'].days && Object.keys(n.sessions['session-old.json'].days).length === 0)
  check('migrate: global days + watermark kept', n.days['2026-12-29'].calls === 1 && n.sessions['session-old.json'].input === 5)
  let threw = false
  try {
    normalizeState({ version: 99, sessions: {}, days: {}, pending: [] })
  } catch {
    threw = true
  }
  check('migrate: unknown version rejected', threw)
}

/* ---------- 2. attribution across syncs, thread switch, second session ---------- */
const env = await makeRoot('main')
const config = makeConfig()
await writeLedger(env.ledgerPath, config)
const today = localDayKey(Date.now())
const b1 = makeBridge(env)

await writeSession(env.cacheDir, 'session-aaa.json', {
  dshSessionId: 'session-aaa',
  input: 100,
  cacheRead: 1000,
  output: 50,
  reasoning: 5,
  last: { inputTokens: 4, cacheReadTokens: 990, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 5, totalTokens: 1044 },
})
let res = await b1.runOnce()
check('sync1: one batch booked', res.changedBatches === 1, JSON.stringify(res))
let state = await readJson(b1.statePath)
check('state on disk is v2', state.version === 2)
let entry = state.sessions['session-aaa.json']
check('sync1: session day bucket booked', entry && entry.days[today] && entry.days[today].input === 100 && entry.days[today].cached === 1000 && entry.days[today].output === 50 && entry.days[today].reasoning === 5 && entry.days[today].calls === 1, JSON.stringify(entry && entry.days))
near('sync1: session cost equals global cost', entry.days[today].costUsd, state.days[today].costUsd, 1e-12)
check('sync1: latest context snapshot stored', entry.latest && entry.latest.contextUsed === 1044 && entry.latest.contextWindow === 996147 && entry.latest.model === 'deepseek-flash', JSON.stringify(entry.latest))

let su = b1.sessionUsage('session-aaa')
check('sessionUsage: matched by dshSessionId', su.matched === true && su.key === 'session-aaa.json', JSON.stringify({ matched: su.matched, key: su.key }))
check('sessionUsage: today row', su.today.calls === 1 && su.today.input === 100 && su.today.cacheRead === 1000 && su.today.output === 50 && su.today.reasoning === 5, JSON.stringify(su.today))
check('sessionUsage: month/total equal today', su.month.calls === 1 && su.total.calls === 1)
check('sessionUsage: days list has cacheRead + date', su.days.length === 1 && su.days[0].date === today && su.days[0].cacheRead === 1000, JSON.stringify(su.days))
check('sessionUsage: latest contextUsed', su.latest && su.latest.contextUsed === 1044)
check('displayInfo: currency + rate from cost-meter', b1.displayInfo().currency === 'CNY' && Math.abs(b1.displayInfo().rate - FX) < 1e-9, JSON.stringify(b1.displayInfo()))

// increment: only the delta lands in the session bucket; global and session stay in lockstep
await writeSession(env.cacheDir, 'session-aaa.json', {
  dshSessionId: 'session-aaa',
  input: 150,
  cacheRead: 1100,
  output: 80,
  reasoning: 10,
  last: { inputTokens: 10, cacheReadTokens: 1100, cacheWriteTokens: 0, outputTokens: 80, reasoningTokens: 12, totalTokens: 1190 },
})
res = await b1.runOnce()
check('sync2: one delta batch', res.changedBatches === 1, JSON.stringify(res))
state = await readJson(b1.statePath)
entry = state.sessions['session-aaa.json']
check('sync2: session day accumulated', entry.days[today].input === 150 && entry.days[today].cached === 1100 && entry.days[today].output === 80 && entry.days[today].reasoning === 10 && entry.days[today].calls === 2, JSON.stringify(entry.days[today]))
near('sync2: session cost equals global cost', entry.days[today].costUsd, state.days[today].costUsd, 1e-12)
check('sync2: latest context refreshed', entry.latest.contextUsed === 1190)

// thread switch: fresh native counters are booked once to the same conversation
await writeSession(env.cacheDir, 'session-aaa.json', {
  dshSessionId: 'session-aaa',
  threadId: 'thread-2',
  input: 7,
  cacheRead: 70,
  output: 3,
  reasoning: 0,
  last: { inputTokens: 2, cacheReadTokens: 70, cacheWriteTokens: 0, outputTokens: 3, reasoningTokens: 0, totalTokens: 75 },
})
res = await b1.runOnce()
check('sync3 (thread switch): one batch', res.changedBatches === 1, JSON.stringify(res))
state = await readJson(b1.statePath)
entry = state.sessions['session-aaa.json']
check('sync3: session day gets fresh counters', entry.days[today].input === 157 && entry.days[today].cached === 1170 && entry.days[today].output === 83 && entry.days[today].calls === 3, JSON.stringify(entry.days[today]))
check('sync3: latest thread + context updated', entry.latest.threadId === 'thread-2' && entry.latest.contextUsed === 75)
near('sync3: session cost equals global cost', entry.days[today].costUsd, state.days[today].costUsd, 1e-12)

// second conversation: isolated attribution, global total adds both
await writeSession(env.cacheDir, 'session-bbb.json', { dshSessionId: 'session-bbb', input: 1, output: 1, cacheRead: 0 })
res = await b1.runOnce()
check('sync4 (second session): one batch', res.changedBatches === 1, JSON.stringify(res))
const sa = b1.sessionUsage('session-bbb')
const sb = b1.sessionUsage('session-aaa')
check('isolation: session-bbb has only its own token', sa.matched && sa.today.calls === 1 && sa.today.input === 1 && sa.today.output === 1, JSON.stringify(sa.today))
check('isolation: session-aaa unchanged by session-bbb', sb.today.calls === 3 && sb.today.input === 157, JSON.stringify(sb.today))
state = await readJson(b1.statePath)
check('global day sums both sessions', state.days[today].calls === 4 && state.days[today].input === 158 && state.days[today].cached === 1170 && state.days[today].output === 84 && state.days[today].reasoning === 10, JSON.stringify(state.days[today]))
check('missing session: unmatched + zero rows', (() => { const m = b1.sessionUsage('session-nope'); return m.matched === false && m.today.calls === 0 && m.total.costUsd === 0 && m.days.length === 0 })())

// unpriced model: parked with its sessionKey, not attributed until priced
await writeSession(env.cacheDir, 'session-ccc.json', { dshSessionId: 'session-ccc', model: 'totally-unknown-model-xyz', input: 42, output: 8 })
res = await b1.runOnce()
state = await readJson(b1.statePath)
check('pending: unpriced batch parked with sessionKey', state.pending.length === 1 && state.pending[0].sessionKey === 'session-ccc.json' && state.pending[0].model === 'totally-unknown-model-xyz', JSON.stringify(state.pending))
check('pending: unpriced batch not in global or session days', state.sessions['session-ccc.json'] && Object.keys(state.sessions['session-ccc.json'].days).length === 0 && state.days[today].calls === 4)
const sc = b1.sessionUsage('session-ccc')
check('pending: sessionUsage shows matched with zero totals', sc.matched === true && sc.total.calls === 0 && sc.days.length === 0, JSON.stringify(sc.total))

// the merged snapshot is still accepted by cost-meter and excludes the pending batch
const snap = await readJson(env.snapshotPath)
const parsedSnap = external.parseExternalUsageSnapshot(snap, config, Date.now())
check('snapshot: cost-meter accepts snapshot after v2 sync', parsedSnap !== null)
check('snapshot: global day reflects all booked sessions', snap.sources[0].days[today].calls === 4 && snap.sources[0].days[today].input === 158)
check('snapshot: no per-session data leaks into external_usage.json', !JSON.stringify(snap).includes('session-aaa'))

// restart: state v2 reloads cleanly, no recount, session buckets preserved
const b2 = makeBridge(env)
res = await b2.runOnce()
check('restart: no recount', res.changedBatches === 0)
const sr = b2.sessionUsage('session-aaa')
check('restart: session usage preserved', sr.matched && sr.today.calls === 3 && sr.today.input === 157 && sr.latest.contextUsed === 75)

/* ---------- 3. HTTP route ---------- */
function ctxWith(rejection) {
  return {
    get(name) {
      if (name !== 'connection') return undefined
      if (rejection === '__missing__') return undefined
      return {
        requestRejection() {
          if (rejection === '__throw__') throw new Error('boom')
          return rejection
        },
      }
    },
  }
}
function callHandler(handler, { method = 'GET', url = SESSION_ROUTE, headers = {} } = {}) {
  return new Promise((resolve) => {
    let body = ''
    const res = {
      statusCode: 0,
      headers: {},
      writeHead(status, headersOut) {
        this.statusCode = status
        this.headers = headersOut || {}
        return this
      },
      end(chunk) {
        if (chunk) body += chunk
        let json = null
        try {
          json = JSON.parse(body)
        } catch {
          json = null
        }
        resolve({ status: this.statusCode, headers: this.headers, body: json, raw: body })
      },
    }
    const req = { method, url, headers: { host: '127.0.0.1:51572', ...headers } }
    Promise.resolve(handler(req, res)).catch((err) => resolve({ status: -1, error: String(err) }))
  })
}

const trusted = createSessionHandler(ctxWith(undefined), b2, { logger: silent })
const okRes = await callHandler(trusted, { url: `${SESSION_ROUTE}?id=session-aaa` })
check('http: trusted GET → 200 ok', okRes.status === 200 && okRes.body && okRes.body.ok === true, JSON.stringify(okRes).slice(0, 240))
check('http: payload carries session usage', okRes.body && okRes.body.matched === true && okRes.body.sessionId === 'session-aaa' && okRes.body.today.calls === 3 && okRes.body.total.input === 157 && okRes.body.latest.contextUsed === 75, JSON.stringify(okRes.body && okRes.body.today))
check('http: payload carries display + source + generatedAt', okRes.body && okRes.body.display && okRes.body.display.currency === 'CNY' && Math.abs(okRes.body.display.rate - FX) < 1e-9 && okRes.body.source === 'Codex App Server' && typeof okRes.body.generatedAt === 'string')
check('http: day rows use client shape (cacheRead)', Array.isArray(okRes.body.days) && okRes.body.days.length === 1 && okRes.body.days[0].cacheRead === 1170)
check('http: headers are JSON + no-store + nosniff', okRes.headers['cache-control'] === 'no-store' && /application\/json/.test(okRes.headers['content-type']) && okRes.headers['x-content-type-options'] === 'nosniff', JSON.stringify(okRes.headers))

const aliasRes = await callHandler(trusted, { url: `${SESSION_ROUTE}?session=session-bbb` })
check('http: ?session= alias accepted', aliasRes.status === 200 && aliasRes.body.matched === true && aliasRes.body.today.input === 1)
const missRes = await callHandler(trusted, { url: `${SESSION_ROUTE}?id=session-nope` })
check('http: unknown session → 200 matched:false', missRes.status === 200 && missRes.body.ok === true && missRes.body.matched === false)
const noId = await callHandler(trusted, { url: SESSION_ROUTE })
check('http: missing id → 400', noId.status === 400 && noId.body.ok === false)
const badId = await callHandler(trusted, { url: `${SESSION_ROUTE}?id=${encodeURIComponent('../etc/passwd')}` })
check('http: invalid id → 400', badId.status === 400 && badId.body.ok === false)
const postRes = await callHandler(trusted, { method: 'POST', url: `${SESSION_ROUTE}?id=session-aaa` })
check('http: POST → 405 with Allow', postRes.status === 405 && postRes.headers.allow === 'GET, HEAD')
const headRes = await callHandler(trusted, { method: 'HEAD', url: `${SESSION_ROUTE}?id=session-aaa` })
check('http: HEAD accepted', headRes.status === 200)

const untrusted = createSessionHandler(ctxWith(403), b2, { logger: silent })
const uRes = await callHandler(untrusted, { url: `${SESSION_ROUTE}?id=session-aaa` })
check('http: untrusted origin → rejection status, no usage', uRes.status === 403 && uRes.body.ok === false && uRes.body.today === undefined, JSON.stringify(uRes))
const missing = createSessionHandler(ctxWith('__missing__'), b2, { logger: silent })
check('http: connection service missing → fails closed 503', (await callHandler(missing)).status === 503)
const throwing = createSessionHandler(ctxWith('__throw__'), b2, { logger: silent })
check('http: trust check throwing → fails closed 503', (await callHandler(throwing)).status === 503)

// handler refreshes from the projection cache on demand: new usage appears without waiting for the 15s timer
await writeSession(env.cacheDir, 'session-aaa.json', {
  dshSessionId: 'session-aaa',
  threadId: 'thread-2',
  input: 17,
  cacheRead: 170,
  output: 6,
  reasoning: 0,
  last: { inputTokens: 5, cacheReadTokens: 170, cacheWriteTokens: 0, outputTokens: 6, reasoningTokens: 0, totalTokens: 181 },
})
const freshRes = await callHandler(trusted, { url: `${SESSION_ROUTE}?id=session-aaa` })
check('http: GET syncs first, returns new delta', freshRes.status === 200 && freshRes.body.matched === true && freshRes.body.today.calls === 4 && freshRes.body.today.input === 167 && freshRes.body.latest.contextUsed === 181, JSON.stringify(freshRes.body && freshRes.body.today))

// route registration
{
  let registered = null
  let effectLabels = []
  const webCtx = {
    effect(fn, label) {
      effectLabels.push(label)
      fn()
    },
    webServer: {
      register(route) {
        registered = route
        return () => {}
      },
    },
  }
  const mountCtx = { inject(names, cb) { cb(webCtx) } }
  const p = mountSessionView(mountCtx, b2, { logger: silent })
  check('mount: returns route path', p === SESSION_ROUTE)
  check('mount: registers exact route + handler + effect', registered && registered.kind === 'exact' && registered.path === SESSION_ROUTE && typeof registered.handler === 'function' && effectLabels.length === 1, JSON.stringify({ registered: registered && { kind: registered.kind, path: registered.path }, effectLabels }))
  const noInject = { }
  check('mount: tolerates missing inject (returns null, no throw)', mountSessionView(noInject, b2, { logger: silent }) === null)
}

/* ---------- 4. client bundle + manifest wiring (static) ---------- */
{
  const pkg = JSON.parse(await fs.readFile(path.join(pluginRoot, 'package.json'), 'utf8'))
  const client = await fs.readFile(path.join(pluginRoot, 'client.js'), 'utf8')
  check('manifest: version 1.2.0', pkg.version === '1.2.0')
  check('manifest: client export + files entry', pkg.exports['./client'] === './client.js' && pkg.files.includes('client.js'))
  check('manifest: dsh.client web + conversation ui inject', pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web' && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  check('client: loads through __ModuleLoader__ with package id', client.includes('window.__ModuleLoader__.load') && client.includes("id: '@local/codex-cost-bridge'"))
  check('client: registers conversation.view tab labelled Codex 用量', client.includes("'conversation.view'") && client.includes('Codex 用量') && client.includes("id: 'codex-cost-bridge-usage'"))
  check('client: reads same-origin session endpoint with credentials', client.includes("'/codex-cost-bridge/session'") && client.includes('credentials: \'same-origin\'') && client.includes('sessionId'))
  check('client: polls every 15s', client.includes('15000'))
  check('client: no JSX / import syntax (raw browser module)', !/\bimport\s|\bexport\s|=>\s*</.test(client.replace(/=>\s*\{/g, '')) && !client.includes('ReactDOM'))
  let threw = false
  try {
    new Function('window', client)
  } catch (err) {
    threw = true
    console.log('     client syntax error:', err.message)
  }
  check('client: parses as plain script', !threw)
}

for (const dir of cleanup) await fs.rm(dir, { recursive: true, force: true })
console.log('')
if (failures.length > 0) {
  console.log(`session-smoke: ${failures.length} FAILED`)
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
console.log(`session-smoke: ${passed} passed, 0 failed`)
