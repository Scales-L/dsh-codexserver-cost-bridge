/**
 * Reading Codex App Server native usage out of DSH's session projection cache,
 * plus the small pure helpers the sync bridge uses to keep its own state.
 *
 * Projection files live in <DSH_HOME>/storages/session_projcache/sessions/*.json.
 * The Codex plugin stores its per-session usage under `record.rows.tavloCodex`
 * (shape: {ver, seq, val}; older projections may wrap it as ["tavloCodex", {ver, seq, val}]).
 * `val.usage.consumed` is a cumulative, session-lifetime token counter:
 *   inputTokens      uncached input tokens
 *   cacheReadTokens  cache-hit input tokens
 *   cacheWriteTokens cache-write tokens
 *   outputTokens     output tokens (reasoningTokens is a subset of this)
 *   reasoningTokens  reasoning tokens (subset of output; informational only)
 * `usage.model` is the model of the most recent model call (e.g. "deepseek-flash").
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const COUNT_KEYS = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']
export const STATE_VERSION = 2
/** Same-origin route the client "Codex 用量" tab reads. */
export const SESSION_ROUTE = '/codex-cost-bridge/session'

const TOKEN_FIELDS = {
  input: 'inputTokens',
  cacheRead: 'cacheReadTokens',
  cacheWrite: 'cacheWriteTokens',
  output: 'outputTokens',
  reasoning: 'reasoningTokens',
}

/** Sum of the billable buckets (reasoning is a subset of output). */
export function tokenTotal(tokens) {
  if (!tokens || typeof tokens !== 'object') return 0
  return toCount(tokens.input) + toCount(tokens.cacheRead) + toCount(tokens.cacheWrite) + toCount(tokens.output)
}

export function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function localDayKey(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function roundUsd(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n * 1e10) / 1e10
}

export function cacheDirFor(dshHome) {
  return path.join(dshHome, 'storages', 'session_projcache', 'sessions')
}

/** Root directory holding DSH session event logs (<root>/<workspace>/<sessionId>/session.v4.jsonl.zstd). */
export function sessionsRootFor(dshHome) {
  return path.join(dshHome, 'sessions')
}

/**
 * Locate the newest readable session event log for one DSH session id by
 * checking <sessionsRoot>/<encoded workspace>/<sessionId>/session.v4.jsonl.zstd.
 * Returns null when no such log exists. Never throws.
 */
export async function findSessionLog(sessionsRoot, dshSessionId) {
  const sid = String(dshSessionId || '')
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..')) return null
  let dirs
  try {
    dirs = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return null
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const file = path.join(sessionsRoot, d.name, sid, 'session.v4.jsonl.zstd')
    try {
      const st = await fs.stat(file)
      if (st.isFile() && st.size > 0) return file
    } catch {
      /* not under this workspace */
    }
  }
  return null
}

/**
 * Replay the Codex plugin's records in a decompressed session event log
 * (JSONL text or Buffer) and return the token deltas in chronological order:
 *   [{ atMs, tokens: { input, cacheRead, cacheWrite, output, reasoning } }]
 *
 * The Codex plugin appends `plugin:tavlo-codex/state-patch` (and occasionally
 * `plugin:tavlo-codex/state`) records carrying `meta.usage.consumed`, a
 * session-lifetime cumulative counter, plus an event timestamp. Walking them
 * and diffing consecutive snapshots reconstructs every token change with the
 * time it happened, which is what per-conversation, per-day attribution needs.
 * Thread switches and counter resets are treated like the live sync treats
 * them (the new counter counts from zero). Malformed lines are ignored.
 */
export function parseCodexLogBatches(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : typeof input === 'string' ? input : ''
  if (!text) return []
  const out = []
  let prev = null
  let prevThread = ''
  for (const line of text.split('\n')) {
    if (!line) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (rec.type !== 'plugin:tavlo-codex/state-patch' && rec.type !== 'plugin:tavlo-codex/state') continue
    const meta = rec.data && typeof rec.data === 'object' ? (rec.data.meta ?? rec.data) : null
    const usage = meta && typeof meta === 'object' ? meta.usage : null
    const consumed = usage && typeof usage === 'object' ? usage.consumed : null
    if (!consumed || typeof consumed !== 'object') continue
    const thread = typeof meta.threadId === 'string' ? meta.threadId : typeof usage.threadId === 'string' ? usage.threadId : ''
    let atMs = Number(rec.time)
    if (!Number.isFinite(atMs) || atMs <= 0) atMs = 0
    else if (atMs < 1e12) atMs *= 1000 // tolerate second-precision timestamps if they ever appear
    const cur = {}
    for (const key of COUNT_KEYS) cur[key] = toCount(consumed[TOKEN_FIELDS[key]])
    if (!prev) {
      // Real Codex logs open with a zero snapshot; a non-zero first snapshot
      // means the log starts mid-stream, so count it at its own timestamp.
      if (tokenTotal(cur) > 0) out.push({ atMs, tokens: { ...cur } })
      prev = cur
      prevThread = thread
      continue
    }
    const threadChanged = Boolean(prevThread && thread && prevThread !== thread)
    const tokens = {}
    let any = false
    for (const key of COUNT_KEYS) {
      const before = threadChanged ? 0 : prev[key]
      const after = cur[key]
      const diff = threadChanged ? after : after >= before ? after - before : after
      tokens[key] = diff
      if (diff > 0) any = true
    }
    prev = cur
    if (thread) prevThread = thread
    if (any) out.push({ atMs, tokens })
  }
  return out
}

/**
 * Decompress a session event log with Node's built-in zstd and return the
 * Codex usage deltas. Throws only when the file cannot be read/decompressed.
 */
export async function readCodexLogBatches(logPath) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('this Node.js runtime has no zstd support')
  const buf = await fs.readFile(logPath)
  return parseCodexLogBatches(zlib.zstdDecompressSync(buf))
}

/**
 * Like parseCodexLogBatches, but also attributes every token delta to the DSH
 * turn/step it belongs to. The Codex plugin writes its usage patch around
 * step/start and step/end in two ways:
 *   step/start -> assistant/message -> tool/call -> patch -> tool/result -> step/end
 *   step/start -> assistant/message -> tool/call -> tool/result -> step/end -> patch
 * so a patch belongs to the currently open step, or to the step that just
 * ended when the step has already closed. Patches without either are ignored.
 *
 * Returns [{ atMs, turn, step, stepAtMs, model, threadId, tokens }] in
 * chronological order. Reasoning is kept for display but is a subset of output.
 */
export function parseCodexLogStepBatches(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : typeof input === 'string' ? input : ''
  if (!text) return []
  const out = []
  let prev = null
  let prevThread = ''
  let prevModel = ''
  let current = null
  let last = null
  let seeded = false
  let createdAt = 0
  const msOf = (value) => {
    let ms = Number(value)
    if (!Number.isFinite(ms) || ms <= 0) return 0
    if (ms < 1e12) ms *= 1000
    return ms
  }

  for (const line of text.split('\n')) {
    if (!line) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (!rec || typeof rec !== 'object') continue
    const data = rec.data && typeof rec.data === 'object' ? rec.data : {}

    if (rec.type === 'session') {
      seeded = rec.isSeeded === true || data.isSeeded === true
      createdAt = Number(rec.createdAt ?? data.createdAt) || 0
      continue
    }

    if (rec.type === 'step/start' || rec.type === 'step/end') {
      const turn = Number(data.turn)
      const step = Number(data.step)
      if (Number.isFinite(turn) && Number.isFinite(step) && step > 0) {
        const at = msOf(rec.time)
        if (rec.type === 'step/start') {
          current = { turn, step, atMs: at }
          last = current
        } else {
          last = { turn, step, atMs: at }
          if (current && current.turn === turn && current.step === step) current = null
        }
      }
      continue
    }

    if (rec.type === 'assistant/message' || rec.type === 'tool/call' || rec.type === 'tool/result') {
      const turn = Number(data.turn)
      const step = Number(data.step)
      if (Number.isFinite(turn) && Number.isFinite(step) && step > 0) {
        const at = msOf(rec.time)
        last = { turn, step, atMs: at }
        if (!current) current = { turn, step, atMs: at }
      }
      continue
    }

    if (rec.type !== 'plugin:tavlo-codex/state-patch' && rec.type !== 'plugin:tavlo-codex/state') continue
    const meta = rec.data && typeof rec.data === 'object' ? (rec.data.meta ?? rec.data) : null
    const usage = meta && typeof meta === 'object' ? meta.usage : null
    const consumed = usage && typeof usage === 'object' ? usage.consumed : null
    if (!consumed || typeof consumed !== 'object') continue
    const thread = typeof meta.threadId === 'string' ? meta.threadId : typeof usage.threadId === 'string' ? usage.threadId : ''
    const model = typeof usage.model === 'string' ? usage.model.trim() : ''
    if (model) prevModel = model
    const atMs = msOf(rec.time)
    const cur = {}
    for (const key of COUNT_KEYS) cur[key] = toCount(consumed[TOKEN_FIELDS[key]])

    let tokens = null
    if (!prev) {
      // A non-zero first snapshot means the log starts mid-stream: count it,
      // exactly like parseCodexLogBatches does, at its own timestamp.
      if (tokenTotal(cur) > 0) tokens = { ...cur }
      prev = cur
      prevThread = thread
    } else {
      const threadChanged = Boolean(prevThread && thread && prevThread !== thread)
      const d = {}
      let any = false
      for (const key of COUNT_KEYS) {
        const before = threadChanged ? 0 : prev[key]
        const after = cur[key]
        const diff = threadChanged ? after : after >= before ? after - before : after
        d[key] = diff
        if (diff > 0) any = true
      }
      prev = cur
      if (thread) prevThread = thread
      if (any) tokens = d
    }
    if (!tokens) continue
    const target = seeded && createdAt > 0 && atMs < createdAt ? null : (current || last)
    if (!target) continue
    out.push({
      atMs,
      turn: target.turn,
      step: target.step,
      stepAtMs: target.atMs || atMs,
      model: model || prevModel,
      threadId: thread || prevThread || '',
      tokens,
    })
  }
  return out
}

/** Decompress a session log and return per-turn/step Codex token deltas. */
export async function readCodexLogStepBatches(logPath) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('this Node.js runtime has no zstd support')
  const buf = await fs.readFile(logPath)
  return parseCodexLogStepBatches(zlib.zstdDecompressSync(buf))
}

function rowValue(row) {
  if (!row || typeof row !== 'object') return undefined
  if ('val' in row) return row.val
  if (Array.isArray(row) && row.length > 1 && row[1] && typeof row[1] === 'object' && 'val' in row[1]) return row[1].val
  return undefined
}

/**
 * Parse one projection JSON text. Returns null when the file has no Codex usage
 * (or no positive usage yet). Never throws on malformed input.
 */
export function parseCodexUsage(text) {
  if (typeof text !== 'string' || !text.includes('tavloCodex')) return null
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  const rows = json?.record?.rows ?? json?.rows
  if (!rows || typeof rows !== 'object') return null
  const val = rowValue(rows.tavloCodex)
  if (!val || typeof val !== 'object') return null
  const usage = val.usage
  if (!usage || typeof usage !== 'object') return null
  const consumed = usage.consumed
  if (!consumed || typeof consumed !== 'object') return null
  const parsed = {
    input: toCount(consumed.inputTokens),
    cacheRead: toCount(consumed.cacheReadTokens),
    cacheWrite: toCount(consumed.cacheWriteTokens),
    output: toCount(consumed.outputTokens),
    reasoning: toCount(consumed.reasoningTokens),
  }
  // reasoning is a subset of output: it must not count as extra billable tokens.
  const total = parsed.input + parsed.cacheRead + parsed.cacheWrite + parsed.output
  if (total <= 0) return null
  // Per-call snapshot kept by the Codex tracker: "last" describes the most
  // recent model call, so last.total / contextWindow is the native context
  // usage shown by the Codex footer. Older projections may not have it.
  const lastRaw = usage.last && typeof usage.last === 'object' ? usage.last : null
  const last = lastRaw
    ? {
        input: toCount(lastRaw.inputTokens),
        cacheRead: toCount(lastRaw.cacheReadTokens),
        cacheWrite: toCount(lastRaw.cacheWriteTokens),
        output: toCount(lastRaw.outputTokens),
        reasoning: toCount(lastRaw.reasoningTokens),
        total: toCount(lastRaw.totalTokens),
      }
    : null
  return {
    threadId: typeof val.threadId === 'string' ? val.threadId : '',
    turnId: typeof usage.turnId === 'string' ? usage.turnId : (typeof val.turnId === 'string' ? val.turnId : ''),
    dshSessionId: typeof val.dshSessionId === 'string' ? val.dshSessionId : '',
    model: typeof usage.model === 'string' ? usage.model.trim() : '',
    contextWindow: Number.isFinite(usage.contextWindow) ? usage.contextWindow : 0,
    baseline: typeof usage.baseline === 'string' ? usage.baseline : '',
    last,
    contextUsed: last && last.total > 0 ? last.total : 0,
    consumed: parsed,
    total,
  }
}

/**
 * Scan the projection cache. Parsed results are memoised per file by
 * (mtimeMs, size) so only files that changed since the last poll are read.
 */
export async function scanSessions(cacheDir, fileCache = new Map()) {
  const result = { files: 0, parsed: 0, changed: 0, sessions: [] }
  let entries
  try {
    entries = await fs.readdir(cacheDir, { withFileTypes: true })
  } catch (err) {
    if (err?.code === 'ENOENT') return result
    throw err
  }
  const present = new Set()
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue
    const file = path.join(cacheDir, ent.name)
    present.add(file)
    result.files += 1
    let st
    try {
      st = await fs.stat(file)
    } catch {
      continue
    }
    const cached = fileCache.get(file)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      if (cached.usage) {
        result.parsed += 1
        result.sessions.push({ key: ent.name, file, mtimeMs: st.mtimeMs, usage: cached.usage })
      }
      continue
    }
    result.changed += 1
    let usage = null
    try {
      usage = parseCodexUsage(await fs.readFile(file, 'utf8'))
    } catch {
      usage = null
    }
    fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, usage })
    if (usage) {
      result.parsed += 1
      result.sessions.push({ key: ent.name, file, mtimeMs: st.mtimeMs, usage })
    }
  }
  for (const key of [...fileCache.keys()]) {
    if (!present.has(key)) fileCache.delete(key)
  }
  return result
}

export function createState(nowMs = Date.now()) {
  return {
    version: STATE_VERSION,
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    sessions: {},
    days: {},
    pending: [],
  }
}

export function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('state is not an object')
  // v1 had only global day buckets; v2 adds per-session day buckets so the
  // context tab can attribute external usage to a conversation. A v1 state
  // upgrades in place: existing watermarks/totals stay, per-session history
  // starts empty (new deltas from now on are attributed to their session).
  if (raw.version !== 1 && raw.version !== STATE_VERSION) throw new Error(`unsupported state version ${JSON.stringify(raw.version)}`)
  if (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) throw new Error('state.sessions is missing')
  if (!raw.days || typeof raw.days !== 'object' || Array.isArray(raw.days)) throw new Error('state.days is missing')
  if (!Array.isArray(raw.pending)) throw new Error('state.pending is missing')
  raw.version = STATE_VERSION
  for (const entry of Object.values(raw.sessions)) {
    if (!entry || typeof entry !== 'object') continue
    if (!entry.days || typeof entry.days !== 'object' || Array.isArray(entry.days)) entry.days = {}
    if (!entry.steps || typeof entry.steps !== 'object' || Array.isArray(entry.steps)) entry.steps = {}
  }
  return raw
}

/** Accumulate one observed delta into a {day -> bucket} map. */
function addToDayMap(map, day, tokens, costUsd, calls = 1) {
  const d = map[day] ?? (map[day] = { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0, calls: 0, costUsd: 0 })
  d.input += toCount(tokens.input)
  d.output += toCount(tokens.output)
  d.cached += toCount(tokens.cacheRead)
  d.cacheWrite += toCount(tokens.cacheWrite)
  d.reasoning += toCount(tokens.reasoning)
  d.calls += toCount(calls)
  d.costUsd += Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0
  return d
}

/** Accumulate one observed delta into the bridge-wide day buckets. */
export function addBatchToDay(state, day, tokens, costUsd, calls = 1) {
  return addToDayMap(state.days, day, tokens, costUsd, calls)
}

/** Accumulate the same delta into one session's own day buckets (state v2). */
export function addBatchToSessionDay(session, day, tokens, costUsd, calls = 1) {
  if (!session || typeof session !== 'object') return null
  if (!session.days || typeof session.days !== 'object' || Array.isArray(session.days)) session.days = {}
  return addToDayMap(session.days, day, tokens, costUsd, calls)
}
