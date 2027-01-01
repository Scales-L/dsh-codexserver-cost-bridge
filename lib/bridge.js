/**
 * CodexCostBridge: polls the session projection cache, diffs cumulative Codex
 * usage per session, prices each delta with cost-meter's own pricing helpers,
 * and publishes everything as a dsh-cost-meter external-usage `days` snapshot
 * (external_usage.json). All state lives in this plugin's own directory:
 *   <DSH_HOME>/storages/codex-cost-bridge/state.json
 * so a restart never re-counts a call and never needs to touch cost-meter.
 */
import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  COUNT_KEYS,
  addBatchToDay,
  addBatchToSessionDay,
  cacheDirFor,
  createState,
  findSessionLog,
  localDayKey,
  normalizeState,
  readCodexLogBatches,
  readCodexLogStepBatches,
  roundUsd,
  scanSessions,
  sessionsRootFor,
  toCount,
  tokenTotal,
} from './usage.js'
import { createConfigReader, loadPricingModules, priceTokens, resolveCostMeterDir } from './pricing-adapter.js'
import { fallbackPricingConfig, loadFallbackModules } from './fallback-pricing.js'

const DAY_LIMIT = 1000 // retain ~2.7 years of active days; keeps the snapshot far below cost-meter's 512 KiB limit
const STEP_LIMIT = 800 // per-session step records kept for the sidebar's per-turn view
const PENDING_LIMIT = 5000
const SNAPSHOT_MAX_BYTES = 500 * 1024 // cost-meter rejects snapshots over 512 KiB; keep a margin
const PRUNE_AFTER_MS = 7 * 86400000

function clampTime(mtimeMs, nowMs) {
  const t = Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : nowMs
  return Math.min(Math.max(t, 0), nowMs)
}

export class CodexCostBridge {
  constructor(options = {}) {
    if (!options.dshHome) throw new Error('CodexCostBridge requires options.dshHome')
    this.dshHome = options.dshHome
    this.profileDir = options.profileDir || ''
    this.costMeterDirOverride = options.costMeterDir || ''
    this.source = String(options.source || 'Codex App Server').slice(0, 64)
    this.importExisting = options.importExisting !== false
    this.intervalMs = Math.max(1000, Number(options.intervalMs) || 15000)
    this.heartbeatMs = Math.max(5000, Number(options.heartbeatMs) || 60000)
    this.logger = options.logger || { info() {}, warn() {}, error() {} }

    const storages = path.join(this.dshHome, 'storages')
    this.storageDir = options.storageDir || path.join(storages, 'codex-cost-bridge')
    this.statePath = options.statePath || path.join(this.storageDir, 'state.json')
    const costMeterStorage = path.join(storages, 'cost-meter')
    this.snapshotPath = options.snapshotPath || path.join(costMeterStorage, 'external_usage.json')
    this.ledgerPath = options.ledgerPath || path.join(costMeterStorage, 'ledger.json')
    this.cacheDir = options.cacheDir || cacheDirFor(this.dshHome)

    this.fileCache = new Map()
    this._stepLogCache = new Map()
    this._seen = new Map()
    this._state = null
    this._display = { currency: 'CNY', rate: 6.6726 }
    this._readConfig = null
    this._timer = null
    this._inflight = null
    this._lastSignature = ''
    this._lastWriteMs = 0
    this._lastLoggedError = null
    this._bootLogged = false
    this._pricingMode = 'none'
    this.status = {
      startedAt: 0,
      lastAttemptAt: 0,
      lastSuccessAt: 0,
      lastWriteAt: 0,
      lastError: null,
      files: 0,
      sessionsSeen: 0,
      sessionsTracked: 0,
      pendingBatches: 0,
      pendingModels: [],
      days: 0,
      today: null,
    }
  }

  start() {
    if (this._timer) return
    this.status.startedAt = Date.now()
    this._timer = setInterval(() => this._tick(), this.intervalMs)
    this._timer.unref?.()
    this._tick()
  }

  stop() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  /** Public: run one sync now. Concurrent callers share the in-flight run. */
  runOnce() {
    if (this._inflight) return this._inflight
    this._inflight = this._sync()
      .catch((err) => {
        this.status.lastError = err?.message || String(err)
        throw err
      })
      .finally(() => {
        this._inflight = null
      })
    return this._inflight
  }

  _tick() {
    this.runOnce().then(
      (res) => {
        if (this._lastLoggedError) {
          const previous = this._lastLoggedError
          this._lastLoggedError = null
          this.logger.info(`[codex-cost-bridge] sync recovered after: ${previous}`)
        }
        if (!this._bootLogged) {
          this._bootLogged = true
          this.logger.info(
            `[codex-cost-bridge] ready: source="${this.source}", today ${res.todayTokens} token(s), ${res.days} day(s), pending ${res.pendingBatches}`,
          )
        }
        if (res.changedBatches > 0) {
          this.logger.info(
            `[codex-cost-bridge] synced +${res.changedBatches} batch(es); today total ${res.todayTokens} tokens / ￥${res.todayCostUsd}; pending ${res.pendingBatches}`,
          )
        }
      },
      (err) => {
        const msg = err?.message || String(err)
        if (msg !== this._lastLoggedError) {
          this._lastLoggedError = msg
          this.logger.warn(`[codex-cost-bridge] sync skipped: ${msg}`)
        }
      },
    )
  }

  async _loadState(nowMs) {
    let text
    try {
      text = await fs.readFile(this.statePath, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return { state: createState(nowMs), fresh: true }
      throw err
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch (err) {
      throw new Error(
        `state file ${this.statePath} is not valid JSON (${err.message}); refusing to resync so usage is not double counted — inspect or back up the file first`,
      )
    }
    // v1 had only bridge-wide day buckets. Remember that we are upgrading so
    // the sync can attribute the already-imported history to each session
    // (from its DSH event log) without touching the bridge-wide buckets.
    const legacy = raw?.version === 1
    return { state: normalizeState(raw), fresh: false, legacy }
  }

  /**
   * One-time v1 -> v2 history attribution. v1 state recorded cumulative
   * counters per session and global day buckets, but no per-session days.
   * For every session that has consumed tokens and no attributed days yet,
   * replay its DSH session event log (Codex plugin state-patch records) to
   * rebuild { day -> tokens/cost } for that conversation. The bridge-wide
   * state.days are left untouched, so nothing is counted twice in cost-meter.
   * Because the legacy global buckets mix per-call costs, per-session token
   * sums are exact while their cost is recomputed with the same price table
   * at each event's timestamp.
   * Returns the number of sessions whose days were populated.
   */
  async _backfillSessionDays(state, modules, config, nowMs) {
    const root = sessionsRootFor(this.dshHome)
    let filled = 0
    for (const [key, entry] of Object.entries(state.sessions || {})) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.days && Object.keys(entry.days).length > 0) continue
      const lifetime = {
        input: toCount(entry.input),
        cacheRead: toCount(entry.cacheRead),
        cacheWrite: toCount(entry.cacheWrite),
        output: toCount(entry.output),
        reasoning: toCount(entry.reasoning),
      }
      const lifetimeBillable = tokenTotal(lifetime)
      if (lifetimeBillable <= 0) continue
      // Pending batches are flushed with addBatchToSessionDay later; leave
      // those sessions alone so the same delta cannot be attributed twice.
      if (state.pending.some((item) => item && item.sessionKey === key)) continue

      const logPath = await findSessionLog(root, entry.dshSessionId)
      let batches = null
      if (logPath) {
        try {
          batches = await readCodexLogBatches(logPath)
        } catch (err) {
          this.logger.warn(
            `[codex-cost-bridge] could not replay session log for ${entry.dshSessionId || key}: ${err?.message || err}`,
          )
        }
      }

      const days = {}
      let ok = false
      let source = ''
      if (batches && batches.length > 0) {
        const total = batches.reduce((sum, b) => sum + tokenTotal(b.tokens), 0)
        let chosen = batches
        if (total > lifetimeBillable) {
          // Log starts before the bridge's import point: keep the newest
          // deltas that add up to the already-recorded lifetime counters.
          chosen = []
          let acc = 0
          for (let i = batches.length - 1; i >= 0 && acc < lifetimeBillable; i -= 1) {
            chosen.unshift(batches[i])
            acc += tokenTotal(batches[i].tokens)
          }
        }
        const sums = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
        ok = true
        for (const b of chosen) {
          const atMs = clampTime(b.atMs, nowMs)
          const priced = priceTokens(modules, config, entry.model, b.tokens, atMs)
          if (!priced) {
            ok = false
            break
          }
          addBatchToSessionDay({ days }, localDayKey(atMs), b.tokens, priced.costUsd, 1)
          for (const k of COUNT_KEYS) sums[k] += toCount(b.tokens[k])
        }
        if (ok) {
          // Log shorter than the recorded lifetime (e.g. rotated/pruned):
          // attribute the remaining counters to the last observed day.
          const leftover = {}
          let leftoverBillable = 0
          for (const k of COUNT_KEYS) {
            const rest = lifetime[k] - sums[k]
            leftover[k] = rest > 0 ? rest : 0
            if (k !== 'reasoning') leftoverBillable += leftover[k]
          }
          if (leftoverBillable > 0) {
            const atMs = clampTime(Number(entry.updatedMs) || nowMs, nowMs)
            const priced = priceTokens(modules, config, entry.model, leftover, atMs)
            if (priced) addBatchToSessionDay({ days }, localDayKey(atMs), leftover, priced.costUsd, 1)
            else ok = false
          }
        }
        source = 'log'
      }
      if (!ok) {
        // No usable log: fall back to attributing the recorded lifetime
        // counters to the day this session was last observed.
        const atMs = clampTime(Number(entry.updatedMs) || nowMs, nowMs)
        const priced = priceTokens(modules, config, entry.model, lifetime, atMs)
        if (!priced) {
          entry.backfillSkipped = 'unpriced'
          continue
        }
        const fallbackDays = {}
        addBatchToSessionDay({ days: fallbackDays }, localDayKey(atMs), lifetime, priced.costUsd, 1)
        entry.days = fallbackDays
        entry.backfilled = true
        entry.backfillSource = 'updatedMs'
        filled += 1
        continue
      }
      if (Object.keys(days).length > 0) {
        entry.days = days
        entry.backfilled = true
        entry.backfillSource = source
        filled += 1
      }
    }
    if (filled > 0) {
      this.logger.info(`[codex-cost-bridge] attributed recorded history to ${filled} session(s)`)
    }
    return filled
  }

  async _sync() {
    const nowMs = Date.now()
    this.status.lastAttemptAt = nowMs

    const costMeterDir =
      this.costMeterDirOverride ||
      resolveCostMeterDir({ dshHome: this.dshHome, profileDir: this.profileDir, override: this.costMeterDirOverride })
    let modules = null
    let config = null
    if (costMeterDir) {
      try {
        modules = await loadPricingModules(costMeterDir)
        if (!this._readConfig) this._readConfig = createConfigReader(this.ledgerPath)
        config = this._readConfig()
      } catch {
        // A missing/unreadable ledger should not stop the bridge: the bundled
        // price snapshot carries the same table shape and peak-hour rules.
        modules = null
        config = null
      }
    }
    if (!modules || !config) {
      modules = loadFallbackModules()
      config = fallbackPricingConfig()
      this._pricingMode = 'bundled'
    } else {
      this._pricingMode = 'cost-meter'
    }

    const { state, fresh, legacy } = await this._loadState(nowMs)
    this._state = state
    this._updateDisplay(modules, config)
    let stateDirty = fresh
    if (legacy && !fresh) {
      const filled = await this._backfillSessionDays(state, modules, config, nowMs)
      if (filled > 0) stateDirty = true
    }
    const scan = await scanSessions(this.cacheDir, this.fileCache)
    this.status.files = scan.files
    this.status.sessionsSeen = scan.sessions.length
    const presentKeys = new Set(scan.sessions.map((s) => s.key))
    for (const key of presentKeys) this._seen.set(key, nowMs)

    let changedBatches = 0
    let imported = 0
    let countedRows = 0

    for (const session of scan.sessions) {
      const usage = session.usage
      const key = session.key
      const cur = usage.consumed
      const prev = state.sessions[key]
      const model = usage.model || prev?.model || ''
      let deltas = null
      let atMs = nowMs

      if (!prev) {
        imported += 1
        stateDirty = true
        if (this.importExisting) {
          atMs = clampTime(session.mtimeMs, nowMs)
          deltas = { ...cur }
          state.sessions[key] = {
            threadId: usage.threadId,
            dshSessionId: usage.dshSessionId,
            model,
            days: {},
            latest: sessionLatest(usage),
            ...cur,
            imported: true,
            updatedMs: nowMs,
          }
        } else {
          // Record the watermark only; everything already consumed is ignored.
          state.sessions[key] = {
            threadId: usage.threadId,
            dshSessionId: usage.dshSessionId,
            model,
            days: {},
            latest: sessionLatest(usage),
            ...cur,
            imported: false,
            updatedMs: nowMs,
          }
        }
      } else {
        const threadChanged = Boolean(prev.threadId && usage.threadId && prev.threadId !== usage.threadId)
        const d = {}
        let any = false
        let backwards = false
        for (const bucket of COUNT_KEYS) {
          const before = threadChanged ? 0 : toCount(prev[bucket])
          const after = toCount(cur[bucket])
          if (after < before) backwards = true
          // Same thread and counters only grow: difference. Otherwise (thread
          // changed, or the tracker reset mid-thread): treat the new counter as fresh usage.
          const diff = threadChanged ? after : after >= before ? after - before : after
          d[bucket] = diff
          if (diff > 0) any = true
        }
        if (any || threadChanged) {
          if (any) {
            deltas = d
            if (threadChanged || backwards) {
              this.logger.info(
                `[codex-cost-bridge] ${threadChanged ? 'thread changed' : 'counter baseline reset'} for session ${usage.dshSessionId || key}; counting new counters from zero`,
              )
            }
          }
          // Also store a bare thread switch (same counters, no delta) so the next
          // increment on the new thread is diffed against the new baseline.
          state.sessions[key] = {
            threadId: usage.threadId || prev.threadId,
            dshSessionId: usage.dshSessionId || prev.dshSessionId,
            model,
            days: prev.days || {},
            steps: prev.steps || {},
            latest: sessionLatest(usage, prev.latest),
            ...cur,
            imported: prev.imported !== false,
            updatedMs: nowMs,
          }
          stateDirty = true
        }
      }

      if (deltas) {
        countedRows += 1
        const day = localDayKey(atMs)
        const priced = priceTokens(modules, config, model, deltas, atMs)
        if (priced) {
          addBatchToDay(state, day, deltas, priced.costUsd, 1)
          addBatchToSessionDay(state.sessions[key], day, deltas, priced.costUsd, 1)
          changedBatches += 1
        } else {
          // Unknown model: keep the watermark advanced but park the tokens so a
          // later price-table update or custom price can flush them with a real cost.
          state.pending.push({
            sessionKey: key,
            model,
            atMs,
            day,
            calls: 1,
            input: deltas.input,
            output: deltas.output,
            cached: deltas.cacheRead,
            cacheWrite: deltas.cacheWrite,
            reasoning: deltas.reasoning,
          })
          stateDirty = true
        }
      }

      // Per-step Codex amounts for the cost radar's turn view. This is a
      // deterministic replay of the DSH session log, so rebuilding it each
      // sync is idempotent and self-heals after restarts or upgrades.
      const stepsChanged = await this._syncSteps(state.sessions[key], usage, modules, config)
      if (stepsChanged) stateDirty = true
    }

    // Retry parked batches whenever prices change.
    if (state.pending.length > 0) {
      const still = []
      let flushed = 0
      for (const item of state.pending) {
        const tokens = {
          input: item.input,
          output: item.output,
          cacheRead: item.cached,
          cacheWrite: item.cacheWrite,
          reasoning: item.reasoning,
        }
        const priced = priceTokens(modules, config, item.model, tokens, item.atMs)
        if (priced) {
          addBatchToDay(state, item.day, tokens, priced.costUsd, item.calls || 1)
          addBatchToSessionDay(state.sessions[item.sessionKey], item.day, tokens, priced.costUsd, item.calls || 1)
          changedBatches += 1
          flushed += 1
        } else {
          still.push(item)
        }
      }
      if (flushed > 0) {
        state.pending = still.length > PENDING_LIMIT ? still.slice(-PENDING_LIMIT) : still
        stateDirty = true
        this.logger.info(`[codex-cost-bridge] flushed ${flushed} pending batch(es) after price became available`)
      }
    }

    // Forget watermarks for sessions whose projection file has been gone for a while.
    for (const [key, entry] of Object.entries(state.sessions)) {
      if (presentKeys.has(key)) continue
      const seen = Math.max(this._seen.get(key) || 0, Number(entry.updatedMs) || 0)
      if (nowMs - seen > PRUNE_AFTER_MS) {
        delete state.sessions[key]
        this._seen.delete(key)
        stateDirty = true
      }
    }

    // Keep the most recent DAY_LIMIT active days.
    const dayKeys = Object.keys(state.days).sort()
    if (dayKeys.length > DAY_LIMIT) {
      for (const old of dayKeys.slice(0, dayKeys.length - DAY_LIMIT)) delete state.days[old]
      stateDirty = true
    }

    if (stateDirty) {
      state.updatedAt = new Date(nowMs).toISOString()
      await this._atomicWrite(this.statePath, JSON.stringify(state, null, 2))
    }

    // Build external_usage.json: keep sources owned by other collectors untouched.
    let days = buildDaysForSnapshot(state)
    let others = await this._readOtherSources()
    const makeSnapshot = () => {
      let sources = [...others, { source: this.source, days }]
      if (sources.length > 8) sources = [sources[sources.length - 1], ...others.slice(0, 7)]
      return { fetchedAt: new Date(nowMs).toISOString(), sources }
    }
    let snapshot = makeSnapshot()
    let size = Buffer.byteLength(JSON.stringify(snapshot))
    while (size > SNAPSHOT_MAX_BYTES && others.length > 0) {
      // Foreign sources are kept byte-for-byte; if their size leaves no room, drop one and warn.
      const dropped = others.pop()
      this.logger.warn(`[codex-cost-bridge] external_usage.json budget reached; dropped foreign source "${dropped?.source}" from the merged snapshot`)
      snapshot = makeSnapshot()
      size = Buffer.byteLength(JSON.stringify(snapshot))
    }
    while (size > SNAPSHOT_MAX_BYTES && Object.keys(days).length > 1) {
      // Extremely long histories: trim our own oldest day and mirror it into state.
      const oldest = Object.keys(days).sort()[0]
      delete days[oldest]
      delete state.days[oldest]
      stateDirty = true
      snapshot = makeSnapshot()
      size = Buffer.byteLength(JSON.stringify(snapshot))
    }
    if (stateDirty) {
      state.updatedAt = new Date(nowMs).toISOString()
      await this._atomicWrite(this.statePath, JSON.stringify(state, null, 2))
    }

    const signature = JSON.stringify(days)
    const needSnapshot =
      signature !== this._lastSignature ||
      nowMs - this._lastWriteMs >= this.heartbeatMs ||
      !existsSync(this.snapshotPath)
    let wrote = false
    if (needSnapshot) {
      await this._atomicWrite(this.snapshotPath, JSON.stringify(snapshot))
      this._lastSignature = signature
      this._lastWriteMs = nowMs
      this.status.lastWriteAt = nowMs
      wrote = true
    }

    const todayKey = localDayKey(nowMs)
    const today = days[todayKey] || null
    const pendingModels = [...new Set(state.pending.map((p) => p.model || '(no model)'))]
    Object.assign(this.status, {
      lastSuccessAt: nowMs,
      lastError: null,
      sessionsTracked: Object.keys(state.sessions).length,
      pendingBatches: state.pending.length,
      pendingModels,
      days: Object.keys(days).length,
      today,
    })
    return {
      pricingMode: this._pricingMode,
      changedBatches,
      imported,
      countedRows,
      wroteSnapshot: wrote,
      todayTokens: today ? today.input + today.output + today.cached + today.cacheWrite : 0,
      todayCostUsd: today ? today.costUsd : 0,
      days: Object.keys(days).length,
      pendingBatches: state.pending.length,
      lastError: null,
    }
  }

  async _readOtherSources() {
    try {
      const st = await fs.stat(this.snapshotPath)
      if (st.size > SNAPSHOT_MAX_BYTES) return []
      const json = JSON.parse(await fs.readFile(this.snapshotPath, 'utf8'))
      const list = Array.isArray(json?.sources)
        ? json.sources
        : json && typeof json === 'object' && (json.days || json.records)
          ? [json]
          : []
      return list.filter((s) => s && typeof s === 'object' && typeof s.source === 'string' && s.source !== this.source).slice(0, 8)
    } catch {
      return []
    }
  }

  _updateDisplay(modules, config) {
    try {
      const currency = String(config?.currency || 'CNY').toUpperCase()
      const rates = modules.exchange?.fxRatesOf?.(config) || {}
      const rate = Number(rates[currency] ?? config?.exchangeRate ?? 1) || 1
      this._display = { currency, rate }
    } catch {
      /* keep the last known display currency */
    }
  }

  /** Currency used by cost-meter (per-USD rate) for client-side formatting. */
  displayInfo() {
    return { ...this._display }
  }

  /**
   * Per-conversation Codex usage: attributed day buckets for one DSH session
   * (state v2) plus the latest native context snapshot from the projection.
   * Pure read of the last synced state; never throws.
   */
  sessionUsage(sessionId) {
    const sid = String(sessionId || '')
    const empty = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, costUsd: 0 })
    const state = this._state
    let entry = null
    let entryKey = ''
    if (state && sid) {
      for (const [key, e] of Object.entries(state.sessions || {})) {
        if (!e || typeof e !== 'object') continue
        if (e.dshSessionId === sid || key === `${sid}.json` || key.replace(/\.json$/, '') === sid) {
          entry = e
          entryKey = key
          break
        }
      }
    }
    const today = empty()
    const month = empty()
    const total = empty()
    const days = []
    if (!entry) {
      return { matched: false, sessionId: sid, key: '', model: '', threadId: '', updatedAt: null, today, month, total, days, steps: [], latest: null }
    }
    const todayKey = localDayKey(Date.now())
    const monthPrefix = todayKey.slice(0, 7)
    for (const date of Object.keys(entry.days || {}).sort()) {
      const d = entry.days[date]
      if (!d || typeof d !== 'object') continue
      const row = {
        date,
        input: toCount(d.input),
        output: toCount(d.output),
        cacheRead: toCount(d.cached),
        cacheWrite: toCount(d.cacheWrite),
        reasoning: toCount(d.reasoning),
        calls: toCount(d.calls),
        costUsd: roundUsd(d.costUsd),
      }
      const tokens = row.input + row.output + row.cacheRead + row.cacheWrite
      if (tokens <= 0 && row.calls <= 0) continue
      days.push(row)
      addUsageRow(total, row)
      if (date.startsWith(monthPrefix)) addUsageRow(month, row)
      if (date === todayKey) addUsageRow(today, row)
    }
    return {
      matched: true,
      sessionId: sid,
      key: entryKey,
      model: entry.model || '',
      threadId: entry.threadId || '',
      imported: entry.imported !== false,
      updatedAt: Number.isFinite(entry.updatedMs) ? new Date(entry.updatedMs).toISOString() : null,
      today,
      month,
      total,
      days: days.reverse(),
      steps: Object.values(entry.steps || {}).sort((a, b) => (Number(a.turn) - Number(b.turn)) || (Number(a.step) - Number(b.step))),
      latest: entry.latest || null,
    }
  }

  /**
   * Rebuild one session's Codex step map from its DSH event log, pricing each
   * delta at its own timestamp. Returns true when the stored steps changed.
   */
  async _syncSteps(entry, usage, modules, config) {
    if (!entry || typeof entry !== 'object') return false
    const sid = usage.dshSessionId || entry.dshSessionId || ''
    if (!sid) return false
    const logPath = await findSessionLog(sessionsRootFor(this.dshHome), sid)
    if (!logPath) return false
    let st
    try {
      st = await fs.stat(logPath)
    } catch {
      return false
    }
    const stamp = `${st.mtimeMs}:${st.size}`
    let cached = this._stepLogCache.get(logPath)
    if (!cached || cached.stamp !== stamp) {
      let batches
      try {
        batches = await readCodexLogStepBatches(logPath)
      } catch {
        return false
      }
      cached = { stamp, batches }
      this._stepLogCache.set(logPath, cached)
      if (this._stepLogCache.size > 256) {
        const first = this._stepLogCache.keys().next().value
        this._stepLogCache.delete(first)
      }
    }
    const map = {}
    for (const batch of cached.batches || []) {
      if (!batch) continue
      const turn = Number(batch.turn)
      const step = Number(batch.step)
      if (!Number.isFinite(turn) || !Number.isFinite(step)) continue
      const key = `${turn}:${step}`
      let rec = map[key]
      if (!rec) {
        rec = map[key] = {
          turn,
          step,
          atMs: Number(batch.stepAtMs) || Number(batch.atMs) || 0,
          lastAtMs: Number(batch.atMs) || 0,
          model: batch.model || entry.model || '',
          threadId: batch.threadId || entry.threadId || '',
          calls: 0,
          tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
          costUsd: 0,
          unpriced: false,
        }
      }
      for (const k of COUNT_KEYS) rec.tokens[k] += toCount(batch.tokens?.[k])
      rec.calls += 1
      rec.lastAtMs = Math.max(rec.lastAtMs || 0, Number(batch.atMs) || 0)
      if (batch.model) rec.model = batch.model
      if (batch.threadId) rec.threadId = batch.threadId
      const priced = priceTokens(modules, config, batch.model || entry.model || '', batch.tokens || {}, Number(batch.atMs) || 0)
      if (priced) rec.costUsd = roundUsd(rec.costUsd + priced.costUsd)
      else if (tokenTotal(batch.tokens) > 0) rec.unpriced = true
    }
    const next = {}
    for (const rec of Object.values(map).sort((a, b) => (a.turn - b.turn) || (a.step - b.step)).slice(-STEP_LIMIT)) {
      next[`${rec.turn}:${rec.step}`] = rec
    }
    const before = JSON.stringify(entry.steps || {})
    const after = JSON.stringify(next)
    if (before === after) return false
    entry.steps = next
    return true
  }

  async _atomicWrite(file, text) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    let handle = null
    try {
      handle = await fs.open(tmp, 'w')
      await handle.writeFile(text, 'utf8')
      await handle.sync().catch(() => {})
      await handle.close()
      handle = null
      await fs.rename(tmp, file)
    } catch (err) {
      try {
        if (handle) await handle.close()
      } catch {
        /* ignore */
      }
      try {
        await fs.unlink(tmp)
      } catch {
        /* ignore */
      }
      throw err
    }
  }
}

function sessionLatest(usage, prev) {
  return {
    threadId: usage.threadId || prev?.threadId || '',
    model: usage.model || prev?.model || '',
    baseline: usage.baseline || prev?.baseline || '',
    contextWindow: Number.isFinite(usage.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow : prev?.contextWindow || 0,
    contextUsed: usage.contextUsed || prev?.contextUsed || 0,
    last: usage.last || prev?.last || null,
  }
}

function addUsageRow(into, row) {
  into.input += row.input
  into.output += row.output
  into.cacheRead += row.cacheRead
  into.cacheWrite += row.cacheWrite
  into.reasoning += row.reasoning
  into.calls += row.calls
  into.costUsd = roundUsd(into.costUsd + row.costUsd)
}

export function buildDaysForSnapshot(state) {
  const out = {}
  for (const key of Object.keys(state.days).sort()) {
    const d = state.days[key]
    const row = {
      input: toCount(d.input),
      output: toCount(d.output),
      cached: toCount(d.cached),
      cacheWrite: toCount(d.cacheWrite),
      reasoning: toCount(d.reasoning),
      calls: toCount(d.calls),
      costUsd: roundUsd(d.costUsd),
    }
    const tokens = row.input + row.output + row.cached + row.cacheWrite
    if (tokens <= 0 && row.calls <= 0) continue
    out[key] = row
  }
  return out
}
