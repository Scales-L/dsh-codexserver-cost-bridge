/**
 * Read-only live check: feed the real external_usage.json and cost-meter ledger
 * config through cost-meter's own snapshot parser and print what it accepted.
 * Run with:  node test/verify-live.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveCostMeterDir } from '../lib/pricing-adapter.js'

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

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const profileDir = process.env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop')
const costMeterDir = resolveCostMeterDir({ dshHome, profileDir })
if (!costMeterDir) {
  console.error('dsh-cost-meter not found')
  process.exit(1)
}
const snapshotPath = path.join(dshHome, 'storages', 'cost-meter', 'external_usage.json')
const ledgerPath = path.join(dshHome, 'storages', 'cost-meter', 'ledger.json')
const statePath = path.join(dshHome, 'storages', 'codex-cost-bridge', 'state.json')
if (!existsSync(snapshotPath)) {
  console.error('missing ' + snapshotPath)
  process.exit(1)
}
const { parseExternalUsageSnapshot } = await import(pathToFileURL(path.join(costMeterDir, 'lib', 'external-usage.js')).href)
const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
const config = JSON.parse(readFileSync(ledgerPath, 'utf8')).config
const parsed = parseExternalUsageSnapshot(snapshot, config, Date.now())
if (!parsed) {
  console.error('cost-meter REJECTED the snapshot at ' + snapshotPath)
  process.exit(1)
}
const { fxRatesOf } = await import(pathToFileURL(path.join(costMeterDir, 'lib', 'exchange-rates.js')).href)
const cnyRate = Number(fxRatesOf(config).CNY) || 0
// cost-meter stores external money as USD (costUsd); the client converts it with the configured display rate.
const fmt = (t) => t ? `$${Number(t.cost ?? t.costUsd).toFixed(6)}${config.currency === 'CNY' && cnyRate ? ` (≈ ¥${(Number(t.cost ?? t.costUsd) * cnyRate).toFixed(2)})` : ''} · in ${t.input ?? 0} · cached ${t.cacheRead ?? t.cached ?? 0} · out ${t.output ?? 0} · calls ${t.calls ?? 0}` : '(none)'
console.log(`snapshot: ${snapshotPath} (${readFileSync(snapshotPath).length} bytes)`)
console.log(`fetchedAt: ${snapshot.fetchedAt}  stale=${parsed.stale}  (money below is USD, as stored by cost-meter)`)
for (const s of parsed.sources) {
  console.log(`- source "${s.source}"`)
  console.log(`    today: ${fmt(s.today)}`)
  console.log(`    month: ${fmt(s.month)}`)
  console.log(`    total: ${fmt(s.total)}`)
}
if (parsed.combined) console.log('combined today:', JSON.stringify(parsed.combined.today ?? parsed.combined))
if (existsSync(statePath)) {
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  const y = new Date()
  const key = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`
  const d = state.days[key]
  console.log(`bridge state: sessions=${Object.keys(state.sessions).length} days=${Object.keys(state.days).length} pending=${state.pending.length}`)
  if (d) console.log(`bridge today raw: input=${d.input} cached=${d.cached} cacheWrite=${d.cacheWrite} output=${d.output} reasoning=${d.reasoning} calls=${d.calls} costUsd=${d.costUsd}`)
}
console.log('OK: cost-meter parsed the live external usage snapshot.')
