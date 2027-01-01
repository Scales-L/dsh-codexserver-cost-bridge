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
import zlib from 'node:zlib'
import { CodexCostBridge } from '../lib/bridge.js'
import { localDayKey, normalizeState, parseCodexLogStepBatches, parseCodexUsage, SESSION_ROUTE } from '../lib/usage.js'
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
const OWNER = { principal: { kind: 'owner' } }
function callHandler(handler, { method = 'GET', url = SESSION_ROUTE, headers = {}, peer = OWNER } = {}) {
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
    Promise.resolve(handler(req, res, peer)).catch((err) => resolve({ status: -1, error: String(err) }))
  })
}

const trusted = createSessionHandler({}, b2, { logger: silent })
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

const untrusted = createSessionHandler({}, b2, { logger: silent })
const uRes = await callHandler(untrusted, { url: `${SESSION_ROUTE}?id=session-aaa`, peer: { principal: { kind: 'remote' } } })
check('http: non-owner Peer → 403, no usage', uRes.status === 403 && uRes.body.ok === false && uRes.body.today === undefined, JSON.stringify(uRes))
const anonRes = await callHandler(untrusted, { url: `${SESSION_ROUTE}?id=session-aaa`, peer: null })
check('http: anonymous (no Peer) → 403', anonRes.status === 403)
const barePeerRes = await callHandler(untrusted, { url: `${SESSION_ROUTE}?id=session-aaa`, peer: {} })
check('http: malformed Peer → 403', barePeerRes.status === 403)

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
  check('mount: registers exact route with auth required + handler + effect', registered && registered.kind === 'exact' && registered.auth === 'required' && registered.path === SESSION_ROUTE && typeof registered.handler === 'function' && effectLabels.length === 1, JSON.stringify({ registered: registered && { kind: registered.kind, auth: registered.auth, path: registered.path }, effectLabels }))
  const noInject = { }
  check('mount: tolerates missing inject (returns null, no throw)', mountSessionView(noInject, b2, { logger: silent }) === null)
}

/* ---------- 3b. v1 -> v2 history backfill from DSH session event logs ---------- */
{
  const env3 = await makeRoot('backfill')
  await writeLedger(env3.ledgerPath, config)
  const dayA = new Date(2026, 11, 28, 10, 0, 0).getTime()
  const dayB = new Date(2026, 11, 29, 10, 0, 0).getTime()
  const keyA = localDayKey(dayA)
  const keyB = localDayKey(dayB)
  const patch = (time, threadId, c) => JSON.stringify({
    type: 'plugin:tavlo-codex/state-patch',
    seq: 1,
    time,
    data: {
      meta: {
        version: 1,
        threadId,
        usage: {
          consumed: {
            inputTokens: c.inputTokens,
            cacheReadTokens: c.cacheReadTokens,
            cacheWriteTokens: 0,
            outputTokens: c.outputTokens,
            reasoningTokens: c.reasoningTokens,
            totalTokens: c.inputTokens + c.cacheReadTokens + c.outputTokens,
          },
        },
      },
    },
  })
  const writeLog = async (sid, rows) => {
    const dir = path.join(env3.root, 'sessions', '--D-deepseek-test--', sid)
    await fs.mkdir(dir, { recursive: true })
    const text = rows.join('\n') + '\n'
    await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')))
  }
  await writeLog('session-old-1', [
    patch(dayA + 60000, 'th-1', { inputTokens: 100, cacheReadTokens: 1000, outputTokens: 50, reasoningTokens: 5 }),
    patch(dayA + 120000, 'th-1', { inputTokens: 100, cacheReadTokens: 1000, outputTokens: 50, reasoningTokens: 5 }),
    patch(dayB + 60000, 'th-1', { inputTokens: 130, cacheReadTokens: 1100, outputTokens: 60, reasoningTokens: 8 }),
  ])
  await writeLog('session-old-2', [
    patch(dayB + 10000, 'th-2', { inputTokens: 10, cacheReadTokens: 50, outputTokens: 5, reasoningTokens: 0 }),
    patch(dayB + 20000, 'th-3', { inputTokens: 1, cacheReadTokens: 2, outputTokens: 0, reasoningTokens: 0 }),
  ])
  await writeSession(env3.cacheDir, 'session-old-1.json', {
    dshSessionId: 'session-old-1', threadId: 'th-1', input: 130, cacheRead: 1100, output: 60, reasoning: 8,
  })
  await writeSession(env3.cacheDir, 'session-old-2.json', {
    dshSessionId: 'session-old-2', threadId: 'th-3', input: 11, cacheRead: 52, output: 5, reasoning: 0,
  })
  const stateDir = path.join(env3.root, 'storages', 'codex-cost-bridge')
  await fs.mkdir(stateDir, { recursive: true })
  const legacyState = {
    version: 1,
    createdAt: new Date(dayA).toISOString(),
    updatedAt: new Date(dayB).toISOString(),
    sessions: {
      'session-old-1.json': { threadId: 'th-1', dshSessionId: 'session-old-1', model: 'deepseek-flash', input: 130, cacheRead: 1100, cacheWrite: 0, output: 60, reasoning: 8, imported: true, updatedMs: dayB + 80000 },
      'session-old-2.json': { threadId: 'th-3', dshSessionId: 'session-old-2', model: 'deepseek-flash', input: 11, cacheRead: 52, cacheWrite: 0, output: 5, reasoning: 0, imported: true, updatedMs: dayB + 80000 },
    },
    days: {
      [keyA]: { input: 100, output: 50, cached: 1000, cacheWrite: 0, reasoning: 5, calls: 1, costUsd: 0.11 },
      [keyB]: { input: 41, output: 15, cached: 152, cacheWrite: 0, reasoning: 3, calls: 1, costUsd: 0.22 },
    },
    pending: [],
  }
  await fs.writeFile(path.join(stateDir, 'state.json'), JSON.stringify(legacyState, null, 2), 'utf8')
  const b3 = makeBridge(env3)
  const res3 = await b3.runOnce()
  const st3 = await readJson(b3.statePath)
  const sa = st3.sessions['session-old-1.json']
  const sb = st3.sessions['session-old-2.json']
  check('backfill: state upgraded to v2 and written', st3.version === 2, JSON.stringify({ version: st3.version }))
  check('backfill: session-old-1 split across two days', sa.days[keyA] && sa.days[keyA].input === 100 && sa.days[keyA].cached === 1000 && sa.days[keyA].output === 50 && sa.days[keyA].calls === 1 && sa.days[keyB] && sa.days[keyB].input === 30 && sa.days[keyB].cached === 100 && sa.days[keyB].output === 10 && sa.days[keyB].calls === 1, JSON.stringify(sa.days))
  check('backfill: session-old-2 thread switch folded into its day', sb.days[keyB] && sb.days[keyB].input === 11 && sb.days[keyB].cached === 52 && sb.days[keyB].output === 5 && sb.days[keyB].calls === 2, JSON.stringify(sb.days))
  near('backfill: per-day cost priced', sa.days[keyA].costUsd + sa.days[keyB].costUsd, (() => { const p1 = pricing.costOf({ input: 100, output: 50, cacheRead: 1000, cacheWrite: 0, reasoning: 0 }, pricing.providerPriceEntryFor('codex', 'deepseek-flash', config.prices, { mode: 'auto', overrides: config.priceOverrides }).entry, dayA + 60000, { enabled: true, effectiveAtMs: Date.parse(config.peakEffectiveAt), windows: config.peakWindows, holidays: config.peakHolidays }); return pricing.usdFromCost(p1, 'USD', FX) })() + (() => { const p2 = pricing.costOf({ input: 30, output: 10, cacheRead: 100, cacheWrite: 0, reasoning: 0 }, pricing.providerPriceEntryFor('codex', 'deepseek-flash', config.prices, { mode: 'auto', overrides: config.priceOverrides }).entry, dayB + 60000, { enabled: true, effectiveAtMs: Date.parse(config.peakEffectiveAt), windows: config.peakWindows, holidays: config.peakHolidays }); return pricing.usdFromCost(p2, 'USD', FX) })(), 1e-9)
  check('backfill: global days untouched (no double count)', st3.days[keyA].calls === 1 && st3.days[keyA].costUsd === 0.11 && st3.days[keyB].calls === 1 && st3.days[keyB].costUsd === 0.22, JSON.stringify(st3.days))
  check('backfill: no new batches booked', res3.changedBatches === 0, JSON.stringify(res3))
  const su3 = b3.sessionUsage('session-old-1')
  check('backfill: sessionUsage totals rebuilt', su3.matched === true && su3.total.input === 130 && su3.total.cacheRead === 1100 && su3.total.output === 60 && su3.total.calls === 2 && su3.days.length === 2, JSON.stringify(su3.total))
  check('backfill: snapshot keeps global shape', !JSON.stringify(await readJson(env3.snapshotPath)).includes('session-old'))
  // Restarting from the upgraded v2 state must not backfill again.
  const b4 = makeBridge(env3)
  await b4.runOnce()
  const st4 = await readJson(b4.statePath)
  check('backfill: second run idempotent', st4.sessions['session-old-1.json'].days[keyA].calls === 1 && st4.sessions['session-old-1.json'].days[keyB].calls === 1)
}

/* ---------- 3c. per-step Codex attribution ---------- */
{
  const base = Date.now() - 60000
  const row = (type, time, data) => JSON.stringify({ type, seq: 1, time, data })
  const patch = (time, consumed, threadId = 'thread-steps') => row('plugin:tavlo-codex/state-patch', time, {
    meta: {
      version: 1, threadId,
      usage: {
        model: 'deepseek-flash',
        consumed: {
          inputTokens: consumed[0], cacheReadTokens: consumed[1], cacheWriteTokens: 0,
          outputTokens: consumed[2], reasoningTokens: consumed[3],
          totalTokens: consumed[0] + consumed[1] + consumed[2],
        },
      },
    },
  })
  const step = (kind, time, turn, stepNo) => row(kind, time, { turn, step: stepNo })
  const line = (text) => text + '\n'

  // pure parser: both patch placements, current-vs-last attribution, and seeded cutoff
  const pure = [
    JSON.stringify({ type: 'session', id: 's-pure', isSeeded: false, createdAt: base - 1000 }),
    step('step/start', base, 2, 1),
    row('assistant/message', base + 100, { turn: 2, step: 1 }),
    patch(base + 400, [100, 1000, 50, 5]),
    step('step/end', base + 500, 2, 1),
    step('step/start', base + 600, 2, 2),
    patch(base + 700, [160, 2000, 80, 10]),
    step('step/end', base + 800, 2, 2),
    step('step/start', base + 900, 2, 3),
    step('step/end', base + 1000, 2, 3),
    patch(base + 1100, [190, 2500, 100, 12]), // post-step-end patch -> step 3
    patch(base + 1200, [190, 2500, 100, 12]), // zero delta -> ignored
  ].join('\n')
  const batches = parseCodexLogStepBatches(pure)
  check('steps: pure parser attributes pre- and post-step-end patches', batches.length === 3 && batches.every((b) => b.turn === 2 && b.step === batches.indexOf(b) + 1), JSON.stringify(batches.map((b) => [b.turn, b.step, b.tokens])))
  check('steps: pure parser token deltas', batches[0]?.tokens.input === 100 && batches[1]?.tokens.input === 60 && batches[1]?.tokens.cacheRead === 1000 && batches[2]?.tokens.input === 30 && batches[2]?.tokens.cacheRead === 500 && batches[2]?.tokens.output === 20 && batches[2]?.tokens.reasoning === 2, JSON.stringify(batches.map((b) => b.tokens)))
  const seededText = [
    JSON.stringify({ type: 'session', id: 's-seed', isSeeded: true, createdAt: base - 100 }),
    step('step/start', base - 500, 1, 1),
    patch(base - 400, [50, 500, 10, 1]),
    step('step/end', base - 300, 1, 1),
    step('step/start', base, 1, 2),
    patch(base + 200, [80, 700, 20, 2]),
    step('step/end', base + 300, 1, 2),
  ].join('\n')
  const seededBatches = parseCodexLogStepBatches(seededText)
  check('steps: seeded delta before createdAt is ignored', seededBatches.length === 1 && seededBatches[0].step === 2 && seededBatches[0].tokens.input === 30 && seededBatches[0].tokens.cacheRead === 200, JSON.stringify(seededBatches))

  // bridge integration: runOnce prices each step and keeps them across runs
  const env4 = await makeRoot('steps')
  await writeLedger(env4.ledgerPath, config)
  const writeStepLog = async (rows) => {
    const dir = path.join(env4.root, 'sessions', '--D-deepseek-test--', 'session-steps')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(rows.join('\n') + '\n', 'utf8')))
  }
  const firstRows = [
    JSON.stringify({ type: 'session', id: 'session-steps', isSeeded: false, createdAt: base - 1000 }),
    step('step/start', base, 1, 1),
    row('assistant/message', base + 100, { turn: 1, step: 1 }),
    patch(base + 400, [100, 1000, 50, 5]),
    step('step/end', base + 500, 1, 1),
    step('step/start', base + 600, 1, 2),
    row('assistant/message', base + 650, { turn: 1, step: 2 }),
    patch(base + 700, [160, 2000, 80, 10]),
    step('step/end', base + 800, 1, 2),
    step('step/start', base + 900, 1, 3),
    row('assistant/message', base + 950, { turn: 1, step: 3 }),
    step('step/end', base + 1000, 1, 3),
    patch(base + 1100, [190, 2500, 100, 12]),
  ]
  await writeStepLog(firstRows)
  await writeSession(env4.cacheDir, 'session-steps.json', {
    dshSessionId: 'session-steps', threadId: 'thread-steps', model: 'deepseek-flash',
    input: 190, cacheRead: 2500, output: 100, reasoning: 12,
    last: { inputTokens: 10, cacheReadTokens: 2500, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 3, totalTokens: 2540 },
  })
  const b5 = makeBridge(env4)
  const res5 = await b5.runOnce()
  const st5 = await readJson(b5.statePath)
  const entry5 = st5.sessions['session-steps.json']
  const sKeys = Object.keys(entry5.steps || {}).sort()
  check('steps: bridge stores one entry per turn/step', sKeys.length === 3 && sKeys.includes('1:1') && sKeys.includes('1:2') && sKeys.includes('1:3'), JSON.stringify(sKeys))
  check('steps: stored step tokens and model', entry5.steps['1:1'].tokens.input === 100 && entry5.steps['1:2'].tokens.input === 60 && entry5.steps['1:3'].tokens.output === 20 && entry5.steps['1:3'].model === 'deepseek-flash' && entry5.steps['1:2'].calls === 1, JSON.stringify(entry5.steps))
  check('steps: bridge prices every step in USD', entry5.steps['1:1'].costUsd > 0 && entry5.steps['1:2'].costUsd > 0 && entry5.steps['1:3'].costUsd > 0 && entry5.steps['1:1'].unpriced === false, JSON.stringify(entry5.steps))
  const entry5Cost = Object.values(entry5.days || {}).reduce((n, d) => n + d.costUsd, 0)
  check('steps: step cost equals session cost', Math.abs(Object.values(entry5.steps).reduce((n, s) => n + s.costUsd, 0) - entry5Cost) < 1e-9, JSON.stringify({ steps: Object.values(entry5.steps).reduce((n, s) => n + s.costUsd, 0), session: entry5Cost }))
  check('steps: sessionUsage exposes steps sorted by turn/step', Array.isArray(b5.sessionUsage('session-steps').steps) && b5.sessionUsage('session-steps').steps.length === 3 && b5.sessionUsage('session-steps').steps[0].step === 1 && b5.sessionUsage('session-steps').steps[2].step === 3, JSON.stringify(b5.sessionUsage('session-steps').steps))
  await b5.runOnce()
  const st5b = await readJson(b5.statePath)
  check('steps: second sync is idempotent', Object.keys(st5b.sessions['session-steps.json'].steps).length === 3 && st5b.sessions['session-steps.json'].steps['1:1'].calls === 1, JSON.stringify(st5b.sessions['session-steps.json'].steps))
  const res5Mode = res5.pricingMode === 'cost-meter' || res5.pricingMode === 'bundled'
  check('steps: runOnce reports pricing mode', res5Mode, JSON.stringify({ mode: res5.pricingMode }))
  // new step appended to the log and projection
  const extraRows = firstRows.concat([
    step('step/start', base + 1200, 1, 4),
    row('assistant/message', base + 1250, { turn: 1, step: 4 }),
    patch(base + 1300, [200, 2600, 110, 13]),
    step('step/end', base + 1400, 1, 4),
  ])
  await writeStepLog(extraRows)
  await new Promise((r) => setTimeout(r, 20))
  await writeSession(env4.cacheDir, 'session-steps.json', {
    dshSessionId: 'session-steps', threadId: 'thread-steps', model: 'deepseek-flash',
    input: 200, cacheRead: 2600, output: 110, reasoning: 13,
    last: { inputTokens: 10, cacheReadTokens: 2600, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 3, totalTokens: 2640 },
  })
  await b5.runOnce()
  const st5c = await readJson(b5.statePath)
  const entry5c = st5c.sessions['session-steps.json']
  check('steps: appended step is added without re-billing earlier steps', Object.keys(entry5c.steps).length === 4 && entry5c.steps['1:4'].tokens.input === 10 && entry5c.steps['1:4'].tokens.cacheRead === 100 && entry5c.steps['1:4'].tokens.output === 10 && entry5c.steps['1:1'].tokens.input === 100, JSON.stringify(entry5c.steps))

  // bridge must also work when no cost-meter ledger/module is available
  const env5 = await makeRoot('fallback')
  const writeFallbackLog = async () => {
    const dir = path.join(env5.root, 'sessions', '--D-deepseek-test--', 'session-fallback')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'session', id: 'session-fallback', isSeeded: false, createdAt: base - 1000 }),
      step('step/start', base, 1, 1),
      row('assistant/message', base + 50, { turn: 1, step: 1 }),
      patch(base + 120, [160, 2000, 80, 10]),
      step('step/end', base + 130, 1, 1),
    ].join('\n') + '\n', 'utf8')))
  }
  await writeFallbackLog()
  await writeSession(env5.cacheDir, 'session-fallback.json', {
    dshSessionId: 'session-fallback', threadId: 'thread-steps', model: 'deepseek-flash',
    input: 160, cacheRead: 2000, output: 80, reasoning: 10,
  })
  const b6 = new CodexCostBridge({
    dshHome: env5.root, cacheDir: env5.cacheDir, ledgerPath: env5.ledgerPath,
    snapshotPath: env5.snapshotPath, costMeterDir: null, importExisting: true,
    intervalMs: 60000, heartbeatMs: 60000, logger: silent,
  })
  const res6 = await b6.runOnce()
  const st6 = await readJson(b6.statePath)
  const snap6 = await readJson(env5.snapshotPath)
  const entry6 = st6.sessions['session-fallback.json']
  const snap6Days = snap6.sources && snap6.sources[0] && snap6.sources[0].days
  check('steps: bundled pricing works without cost-meter', res6.pricingMode === 'bundled' && Object.values(snap6Days || {}).some((d) => d.costUsd > 0), JSON.stringify({ mode: res6.pricingMode, days: snap6Days }))
  check('steps: fallback-priced step exists', entry6 && entry6.steps && entry6.steps['1:1'] && entry6.steps['1:1'].costUsd > 0 && entry6.steps['1:1'].unpriced === false, JSON.stringify(entry6 && entry6.steps))
  const b7 = new CodexCostBridge({
    dshHome: env5.root, cacheDir: env5.cacheDir, ledgerPath: env5.ledgerPath,
    snapshotPath: env5.snapshotPath, costMeterDir: null, importExisting: true,
    intervalMs: 60000, heartbeatMs: 60000, logger: silent,
  })
  await b7.runOnce()
  const st7 = await readJson(b7.statePath)
  check('steps: bundled mode rewrite stays idempotent', st7.sessions['session-fallback.json'].steps['1:1'].calls === 1 && st7.days[Object.keys(st7.days)[0]].calls === 1, JSON.stringify(st7.days))
}

/* ---------- 4. client bundle + manifest wiring (static) ---------- */
{
  const pkg = JSON.parse(await fs.readFile(path.join(pluginRoot, 'package.json'), 'utf8'))
  const client = await fs.readFile(path.join(pluginRoot, 'client.js'), 'utf8')
  const patch = await fs.readFile(path.join(pluginRoot, 'cordis.patch.yml'), 'utf8')
  check('manifest: version 1.4.0', pkg.version === '1.4.0')
  check('manifest: renamed package and bundle entry', pkg.name === 'dsh-codexserver-cost-bridge' && patch.includes("id: dsh-codexserver-cost-bridge") && patch.includes("name: 'dsh-codexserver-cost-bridge'"))
  check('manifest: client export + files entry', pkg.exports['./client'] === './client.js' && pkg.files.includes('client.js'))
  check('manifest: dsh.client web + conversation ui inject', pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web' && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  check('client: loads through __ModuleLoader__ with package id', client.includes('window.__ModuleLoader__.load') && client.includes("id: 'dsh-codexserver-cost-bridge'"))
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
