window.__ModuleLoader__.load({
  id: 'dsh-codexserver-cost-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useCallback } = React
    const ROUTE = '/codex-cost-bridge/session'
    const POLL_MS = 15000

    const C = {
      text: 'var(--dsw-alias-label-primary, #e6e6e6)',
      secondary: 'var(--dsw-alias-label-secondary, #a8a8a8)',
      tertiary: 'var(--dsw-alias-label-tertiary, #8a8a8a)',
      border: 'var(--dsw-alias-border-primary, rgba(128,128,128,0.28))',
      card: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.09))',
      accent: 'var(--dsw-alias-brand-primary, #4d8dff)',
      warn: 'var(--dsw-alias-warn-primary, #e0a13a)',
    }
    const S = {
      panel: {
        height: '100%',
        overflow: 'auto',
        boxSizing: 'border-box',
        padding: '20px 24px 28px',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
        color: C.text,
        fontFamily: 'inherit',
        fontSize: '13px',
        lineHeight: 1.5,
      },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      titleWrap: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      title: { margin: 0, fontSize: '20px', fontWeight: 650, letterSpacing: '0.2px' },
      sub: { color: C.secondary, fontSize: '12px', wordBreak: 'break-all' },
      button: {
        appearance: 'none',
        border: `1px solid ${C.border}`,
        background: 'transparent',
        color: C.text,
        borderRadius: '8px',
        padding: '6px 14px',
        fontSize: '12px',
        cursor: 'pointer',
        fontFamily: 'inherit',
        flexShrink: 0,
      },
      note: {
        color: C.secondary,
        fontSize: '12px',
        padding: '10px 12px',
        border: `1px solid ${C.border}`,
        borderRadius: '10px',
        background: C.card,
      },
      cards: { display: 'flex', gap: '12px', flexWrap: 'wrap' },
      card: {
        flex: '1 1 220px',
        minWidth: '220px',
        boxSizing: 'border-box',
        border: `1px solid ${C.border}`,
        borderRadius: '12px',
        padding: '12px 14px',
        background: C.card,
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      },
      cardTitle: { fontSize: '12px', color: C.secondary },
      cardValue: { fontSize: '24px', fontWeight: 650, letterSpacing: '0.3px' },
      cardMeta: { fontSize: '11.5px', color: C.secondary, wordBreak: 'break-word' },
      contextCard: {
        border: `1px solid ${C.border}`,
        borderRadius: '12px',
        padding: '12px 14px',
        background: 'transparent',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      },
      contextRow: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      bar: { flex: '1 1 220px', height: '8px', borderRadius: '999px', background: 'rgba(128,128,128,0.25)', overflow: 'hidden', minWidth: '160px' },
      barFill: { height: '100%', borderRadius: '999px', background: C.accent },
      tableWrap: { overflowX: 'auto', border: `1px solid ${C.border}`, borderRadius: '12px' },
      table: { minWidth: '780px', display: 'flex', flexDirection: 'column' },
      tr: {
        display: 'grid',
        gridTemplateColumns: '1.05fr 0.65fr 1fr 1fr 0.9fr 1fr 0.9fr',
        gap: '8px',
        padding: '8px 14px',
        alignItems: 'center',
        borderTop: `1px solid ${C.border}`,
        fontSize: '12px',
        fontVariantNumeric: 'tabular-nums',
      },
      th: {
        display: 'grid',
        gridTemplateColumns: '1.05fr 0.65fr 1fr 1fr 0.9fr 1fr 0.9fr',
        gap: '8px',
        padding: '8px 14px',
        alignItems: 'center',
        fontSize: '11.5px',
        color: C.secondary,
      },
      num: { textAlign: 'right' },
      empty: { padding: '18px', border: `1px dashed ${C.border}`, borderRadius: '12px', color: C.secondary },
      error: { padding: '10px 12px', border: '1px solid rgba(220,90,90,0.5)', borderRadius: '10px', color: 'var(--dsw-alias-danger-primary, #e06c6c)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      footer: { color: C.tertiary, fontSize: '11px' },
      sectionTitle: { fontSize: '13px', fontWeight: 600, margin: 0 },
    }

    function fmtInt(n) {
      const v = Number(n) || 0
      try {
        return Math.round(v).toLocaleString('en-US')
      } catch {
        return String(Math.round(v))
      }
    }
    function fmtTokens(n) {
      const v = Number(n) || 0
      if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
      if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
      if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
      return String(Math.round(v))
    }
    function symbolFor(currency) {
      switch (String(currency || 'CNY').toUpperCase()) {
        case 'USD':
          return '$'
        case 'CNY':
        case 'RMB':
          return '¥'
        case 'EUR':
          return '€'
        case 'GBP':
          return '£'
        case 'JPY':
          return '¥'
        default:
          return `${String(currency || '').toUpperCase()} `
      }
    }
    function fmtCost(usd, display) {
      const rate = Number(display && display.rate) > 0 ? Number(display.rate) : 1
      const value = (Number(usd) || 0) * rate
      const digits = value !== 0 && value < 0.01 ? 6 : 4
      return `${symbolFor(display && display.currency)}${value.toFixed(digits)}`
    }
    function billable(row) {
      if (!row) return 0
      return (Number(row.input) || 0) + (Number(row.output) || 0) + (Number(row.cacheRead) || 0) + (Number(row.cacheWrite) || 0)
    }

    function SummaryCard(props) {
      const row = props.row || {}
      const display = props.display
      return h(
        'div',
        { style: S.card },
        h('div', { style: S.cardTitle }, props.title),
        h('div', { style: S.cardValue }, fmtCost(row.costUsd, display)),
        h('div', { style: S.cardMeta }, `记账批次 ${fmtInt(row.calls)} 次 · 合计 ${fmtTokens(billable(row))} tokens`),
        h('div', { style: S.cardMeta }, `未缓存输入 ${fmtInt(row.input)} · 缓存读取 ${fmtInt(row.cacheRead)} · 输出 ${fmtInt(row.output)}`),
        ` `,
      )
    }

    function CodexSessionUsage(props) {
      const sessionId = props && props.sessionId
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(false)

      const load = useCallback(
        (showSpinner) => {
          if (!sessionId) return undefined
          let alive = true
          if (showSpinner) setLoading(true)
          fetch(`${ROUTE}?id=${encodeURIComponent(sessionId)}`, {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
            cache: 'no-store',
          })
            .then((res) =>
              res
                .json()
                .catch(() => null)
                .then((body) => {
                  if (!res.ok || !body || body.ok === false) {
                    const detail = body && body.error ? body.error : `HTTP ${res.status}`
                    throw new Error(detail)
                  }
                  return body
                }),
            )
            .then((body) => {
              if (!alive) return
              setData(body)
              setError('')
            })
            .catch((err) => {
              if (alive) setError(String((err && err.message) || err))
            })
            .finally(() => {
              if (alive && showSpinner) setLoading(false)
            })
          return () => {
            alive = false
          }
        },
        [sessionId],
      )

      useEffect(() => {
        setData(null)
        setError('')
        const cancel = load(true)
        return () => {
          if (typeof cancel === 'function') cancel()
        }
      }, [load])

      useEffect(() => {
        const timer = setInterval(() => {
          load(false)
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      const header = h(
        'div',
        { style: S.header },
        h(
          'div',
          { style: S.titleWrap },
          h('h2', { style: S.title }, 'Codex 原生用量'),
          h('div', { style: S.sub }, `本对话 · ${sessionId || '未知会话'}`),
        ),
        h(
          'button',
          {
            type: 'button',
            style: S.button,
            onClick: () => {
              setError('')
              load(true)
            },
          },
          loading ? '刷新中…' : '刷新',
        ),
      )

      const note = h(
        'div',
        { style: S.note },
        '只统计本对话里 Codex App Server 的原生调用（Codex 提供方模型）。数据由 dsh-codexserver-cost-bridge 按 cost-meter 的计价表换算，同时汇入「设置 → 费用 → 概览」的外部用量；与 cost-meter「费用」页的 DSH 账本口径分开，互不重复。',
      )

      const children = [header, note]
      if (error) {
        children.push(
          h(
            'div',
            { style: S.error, role: 'status' },
            `读取失败：${error}`,
            h(
              'button',
              {
                type: 'button',
                style: S.button,
                onClick: () => {
                  setError('')
                  load(true)
                },
              },
              '重试',
            ),
          ),
        )
      }

      if (!data) {
        children.push(h('div', { style: S.empty }, loading ? '正在读取本对话的 Codex 用量…' : error ? '暂时读不到用量。' : '暂无数据'))
        return h('div', { style: S.panel, 'data-ccb-session-usage': '1' }, ...children)
      }

      const display = data.display || { currency: 'CNY', rate: 1 }
      if (!data.matched) {
        children.push(
          h(
            'div',
            { style: S.empty },
            '本对话还没有可归属的 Codex 原生用量。说明：升级到本插件 1.2.0 之前已发生的 Codex 用量只记在总账里，无法回溯拆分到对话；从升级后开始的新增用量会记到对应对话名下。仅使用 DSH 自身模型（非 Codex 提供方）的对话也不会出现在这里。',
          ),
        )
      } else {
        children.push(
          h(
            'div',
            { style: S.cards },
            h(SummaryCard, { title: '今日（本对话）', row: data.today, display }),
            h(SummaryCard, { title: '本月（本对话）', row: data.month, display }),
            h(SummaryCard, { title: '累计（本对话）', row: data.total, display }),
          ),
        )

        const latest = data.latest
        if (latest && Number(latest.contextWindow) > 0) {
          const used = Number(latest.contextUsed) || 0
          const win = Number(latest.contextWindow) || 0
          const pct = win > 0 ? Math.min(100, Math.max(0, (used / win) * 100)) : 0
          children.push(
            h(
              'div',
              { style: S.contextCard },
              h(
                'div',
                { style: S.contextRow },
                h('div', { style: S.sectionTitle }, `上下文占用 ${pct.toFixed(1)}%`),
                h('div', { style: S.bar, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(pct) }, h('div', { style: { ...S.barFill, width: `${pct.toFixed(1)}%` } })),
              ),
              h(
                'div',
                { style: S.cardMeta },
                `最近一次模型调用：${fmtInt(used)} / ${fmtInt(win)} tokens（含缓存读取） · 模型 ${latest.model || data.model || '—'}`,
              ),
              Number(latest.contextUsed) === 0
                ? h('div', { style: S.cardMeta }, '提示：投影里还没有最近一次调用的上下文快照，等 Codex 下一次输出用量后更新。')
                : null,
            ),
          )
        }
      }

      if (data.matched && data.days && data.days.length > 0) {
        const rows = []
        rows.push(
          h(
            'div',
            { style: S.th, key: 'head' },
            h('span', null, '日期'),
            h('span', { style: S.num }, '批次'),
            h('span', { style: S.num }, '未缓存输入'),
            h('span', { style: S.num }, '缓存读取'),
            h('span', { style: S.num }, '缓存写入'),
            h('span', { style: S.num }, '输出'),
            h('span', { style: S.num }, '费用'),
          ),
        )
        for (const row of data.days) {
          rows.push(
            h(
              'div',
              { style: S.tr, key: row.date },
              h('span', null, row.date),
              h('span', { style: S.num }, fmtInt(row.calls)),
              h('span', { style: S.num }, fmtInt(row.input)),
              h('span', { style: S.num }, fmtInt(row.cacheRead)),
              h('span', { style: S.num }, fmtInt(row.cacheWrite)),
              h('span', { style: S.num }, fmtInt(row.output)),
              h('span', { style: S.num }, fmtCost(row.costUsd, display)),
            ),
          )
        }
        children.push(
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, h('h3', { style: S.sectionTitle }, '按本地日期拆分'), h('div', { style: S.tableWrap }, h('div', { style: S.table }, ...rows))),
        )
      }

      let stamp = ''
      try {
        stamp = new Date(data.generatedAt).toLocaleTimeString()
      } catch {
        stamp = ''
      }
      children.push(
        h(
          'div',
          { style: S.footer },
          `更新于 ${stamp} · 每 15 秒自动刷新 · 计价币种 ${display.currency}（1 USD = ${display.rate} ${display.currency}）· 费用为估算，按 cost-meter 当前价格表与峰谷规则计算`,
        ),
      )

      return h('div', { style: S.panel, 'data-ccb-session-usage': '1' }, ...children)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        let dispose = null
        let withdrawn = false
        const withdraw = () => {
          if (withdrawn) return
          withdrawn = true
          try {
            if (typeof dispose === 'function') dispose()
            else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
          } catch { /* ignore */ }
          dispose = null
        }
        // When @scales-l/dsh-cost-guard is installed it owns the Codex usage view (inside DSH Cost Guard);
        // the standalone 「Codex 用量」 tab is withdrawn so the two never compete for space.
        try {
          if (typeof window !== 'undefined' && window.__DSH_COST_GUARD_ACTIVE__) return
        } catch { /* ignore */ }
        try {
          dispose = ctx.slots.inject('conversation.view', () =>
            ctx.slots.register(
              { name: 'conversation.view', id: 'codex-cost-bridge-usage', order: 101, label: () => 'Codex 用量', locale: 'codex-cost-bridge' },
              CodexSessionUsage,
            ),
          )
        } catch { dispose = null }
        try {
          if (typeof window !== 'undefined') window.addEventListener('dsh-cost-guard:ready', withdraw)
        } catch { /* ignore */ }
      },
    }
  },
})
