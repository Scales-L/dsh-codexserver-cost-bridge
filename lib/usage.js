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

export const COUNT_KEYS = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']
export const STATE_VERSION = 2
/** Same-origin route the client "Codex 用量" tab reads. */
export const SESSION_ROUTE = '/codex-cost-bridge/session'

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
