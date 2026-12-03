'use client'

// Swing: five-minute Up or Down windows on a team's win chance, run the way
// Polymarket runs its crypto Up/Down markets (docs/contracts.md §5).

import clsx from 'clsx'
import { useMemo, useState } from 'react'
import { cents } from '@/lib/model/format'
import type { Point } from '@/lib/model/series'
import { health, swingFee, windowAt, money, SWING_FEE, type Hold, type Quote, type Window } from '@/lib/sim/exchange'
import type { Feed } from '@/lib/sim/feed'
import { useSize } from '../screens/charts'
import { useExchange } from '../trade/exchange'
import { AccountCard, clock, GameBar, ResultPicker, Toast, usePicked, VenueStrip } from '../trade/parts'

/** Clock time; with seconds when windows are shorter than a minute (a replay). */
const hhmm = (t: number, secs = false) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(secs ? { second: '2-digit' as const } : {}) })

export function SwingScreen() {
  const x = useExchange()
  const feed = usePicked()
  const [which, setWhich] = useState<'now' | 'next'>('now')
  const cur = windowAt(x.fs, feed.result)
  const next = windowAt(x.fs, feed.result, cur.end)
  const w = which === 'now' ? cur : next
  const q = x.quote(w)

  return (
    <div>
      <GameBar />
      <Toast />
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-5">
          <section aria-label="Swing window" className="puff rounded-[28px] p-5 md:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="text-[22px] font-medium tracking-tight md:text-[26px]">{feed.label}: Up or Down</h1>
                <p className="text-[15px] text-muted tabular-nums">{hhmm(cur.start, x.fs.windowS < 60)} to {hhmm(cur.end, x.fs.windowS < 60)} · resolves on the {x.fs.twapS}s average of the three-venue median</p>
              </div>
              <ResultPicker />
            </div>
            <Window_ feed={feed} w={cur} q={which === 'now' ? q : x.quote(cur)} />
          </section>
          <History feed={feed} cur={cur} />
          <VenueStrip feed={feed} />
        </div>
        <aside className="space-y-4 lg:sticky lg:top-24">
          <div role="tablist" aria-label="Window" className="flex gap-1.5">
            {([['now', `Now · ends in ${clock(cur.end - x.fs.now)}`], ['next', `Next · ${hhmm(next.start, x.fs.windowS < 60)}`]] as const).map(([k, label]) => (
              <button key={k} role="tab" aria-selected={which === k} onClick={() => setWhich(k)}
                className={clsx('h-10 flex-1 rounded-full text-[14px] font-medium tabular-nums', which === k ? 'pill-on' : 'pill text-second')}>{label}</button>
            ))}
          </div>
          <BuyBox w={w} q={q} />
          <Holdings />
          <AccountCard />
        </aside>
      </div>
    </div>
  )
}

/** The window as it plays: price to beat, the live price against it, the countdown and the line. */
function Window_({ feed, w, q }: { feed: Feed; w: Window; q: Quote }) {
  const x = useExchange()
  const left = w.end - x.fs.now
  const diff = q.live !== null && q.beat !== null ? q.live - q.beat : null
  const pts = useMemo(() => feed.line.filter(([t]) => t >= w.start - x.fs.windowS), [feed.line, w.start, x.fs.windowS])
  return (
    <>
      <div className="mt-5 grid grid-cols-3 gap-4">
        <div>
          <p className="text-[13px] text-muted">Price to beat</p>
          <p className="text-[24px] font-medium tracking-tight tabular-nums md:text-[30px]">{q.beat === null ? 'Setting' : `${(q.beat * 100).toFixed(1)}¢`}</p>
        </div>
        <div>
          <p className="text-[13px] text-muted">Current price</p>
          <p className={clsx('text-[24px] font-medium tracking-tight tabular-nums md:text-[30px]', diff === null ? '' : diff >= 0 ? 'text-up' : 'text-down')}>
            {q.live === null ? '-' : `${(q.live * 100).toFixed(1)}¢`}
          </p>
          {diff !== null && <p className={clsx('text-[13px] font-medium tabular-nums', diff >= 0 ? 'text-up' : 'text-down')}>{diff >= 0 ? '▲' : '▼'} {Math.abs(diff * 100).toFixed(1)}¢ {diff >= 0 ? 'Up so far' : 'Down so far'}</p>}
        </div>
        <div className="text-right">
          <p className="text-[13px] text-muted">Ends in</p>
          <p className="text-[24px] font-medium tracking-tight tabular-nums md:text-[30px]">{clock(left)}</p>
          <div className="ml-auto mt-1 h-1 w-24 overflow-hidden rounded-full bg-tint/[0.08]" aria-hidden>
            <div className="h-full rounded-full bg-accent transition-[width] duration-1000 ease-linear" style={{ width: `${Math.min(100, (1 - left / x.fs.windowS) * 100)}%` }} />
          </div>
        </div>
      </div>
      <WindowChart pts={pts} beat={q.beat} start={w.start} end={w.end} />
      <div className="mt-4 grid grid-cols-2 gap-2">
        <div className="rounded-[14px] bg-up/[0.08] px-4 py-3">
          <p className="text-[13px] text-up">Up</p>
          <p className="text-[22px] font-medium tabular-nums text-up">{Math.round(q.up.ask * 100)}¢</p>
          <p className="text-[12px] text-muted">{Math.round(q.fair * 100)}% chance it ends at or above</p>
        </div>
        <div className="rounded-[14px] bg-down/[0.08] px-4 py-3">
          <p className="text-[13px] text-down">Down</p>
          <p className="text-[22px] font-medium tabular-nums text-down">{Math.round(q.down.ask * 100)}¢</p>
          <p className="text-[12px] text-muted">{Math.round((1 - q.fair) * 100)}% chance it ends below</p>
        </div>
      </div>
    </>
  )
}

function WindowChart({ pts, beat, start, end }: { pts: Point[]; beat: number | null; start: number; end: number }) {
  const [ref, { w, h }] = useSize<HTMLDivElement>({ w: 640, h: 220 })
  const view = useMemo(() => {
    if (pts.length < 2) return null
    const t0 = pts[0]![0], t1 = Math.max(end, pts.at(-1)![0])
    let lo = Math.min(...pts.map((p) => p[1]), beat ?? 1), hi = Math.max(...pts.map((p) => p[1]), beat ?? 0)
    const pad = Math.max(0.004, (hi - lo) * 0.25); lo -= pad; hi += pad
    const X = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * w
    const Y = (v: number) => 14 + (1 - (v - lo) / (hi - lo)) * (h - 28)
    const d = pts.map(([t, v], i) => `${i ? 'L' : 'M'}${X(t).toFixed(1)} ${Y(v).toFixed(1)}`).join('')
    return { X, Y, d, last: pts.at(-1)! }
  }, [pts, beat, end, w, h])
  return (
    <div ref={ref} role="img" aria-label={`Win chance this window${beat !== null ? `, price to beat ${cents(beat)}` : ''}`} className="relative mt-5 h-[220px] overflow-hidden rounded-[20px] border border-line">
      {view ? (
        <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="absolute inset-0 size-full" aria-hidden>
          <rect x={view.X(start)} y={0} width={Math.max(0, view.X(end) - view.X(start))} height={h} fill="var(--color-accent)" opacity={0.04} />
          {beat !== null && <line x1={0} x2={w} y1={view.Y(beat)} y2={view.Y(beat)} stroke="var(--color-dim)" strokeDasharray="4 5" vectorEffect="non-scaling-stroke" />}
          <path d={view.d} fill="none" stroke={beat === null || view.last[1] >= beat ? 'var(--color-up)' : 'var(--color-down)'} strokeWidth={2.25} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          <line x1={view.X(end)} x2={view.X(end)} y1={0} y2={h} stroke="var(--color-faint)" vectorEffect="non-scaling-stroke" />
          <circle cx={view.X(view.last[0])} cy={view.Y(view.last[1])} r={4} fill="var(--color-accent)" />
        </svg>
      ) : <p className="grid h-full place-items-center text-sm text-muted">The line starts once the Feed has two prices.</p>}
      {view && beat !== null && <span className="absolute left-3 rounded bg-surface/90 px-1.5 text-[11px] font-medium text-muted" style={{ top: view.Y(beat) - 18 }}>Price to beat</span>}
    </div>
  )
}

/** The last few windows, Up or Down, so a fan sees the rhythm. */
function History({ feed, cur }: { feed: Feed; cur: Window }) {
  const x = useExchange()
  const past = useMemo(() => {
    const out: { start: number; up: boolean | null; move: number | null }[] = []
    for (let k = 1; k <= 10; k++) {
      const start = cur.start - k * x.fs.windowS
      const b = x.ctx.twap(feed.result, start), f = x.ctx.twap(feed.result, start + x.fs.windowS)
      out.push({ start, up: b === null || f === null ? null : f >= b, move: b === null || f === null ? null : f - b })
    }
    return out.reverse()
  }, [x.ctx, feed.result, cur.start, x.fs.windowS])
  if (!past.some((p) => p.up !== null)) return null
  return (
    <section aria-label="Past windows" className="flat rounded-[20px] p-4">
      <p className="text-[13px] text-muted">Past windows</p>
      <ol className="mt-2 flex gap-1.5 overflow-x-auto scrollbar-hide">
        {past.map((p) => (
          <li key={p.start} title={`${hhmm(p.start, x.fs.windowS < 60)}${p.move === null ? '' : `, ${p.move >= 0 ? '+' : ''}${(p.move * 100).toFixed(1)}¢`}`}
            className={clsx('flex h-12 min-w-[3.25rem] flex-col items-center justify-center rounded-[12px] text-[12px] font-medium tabular-nums',
              p.up === null ? 'bg-tint/[0.05] text-dim' : p.up ? 'bg-up/10 text-up' : 'bg-down/10 text-down')}>
            <span>{p.up === null ? '·' : p.up ? '▲ Up' : '▼ Down'}</span>
            <span className="text-[10px] text-muted">{hhmm(p.start, x.fs.windowS < 60)}</span>
          </li>
        ))}
      </ol>
    </section>
  )
}

const ADD = [1, 5, 10, 100] as const

function BuyBox({ w, q }: { w: Window; q: Quote }) {
  const x = useExchange()
  const [side, setSide] = useState<'up' | 'down'>('up')
  const [mode, setMode] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('10')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const held = x.acct.swing.find((h) => h.key === w.key)
  const dollars = Number(amount) || 0
  const p = mode === 'buy' ? (side === 'up' ? q.up.ask : q.down.ask) : side === 'up' ? q.up.bid : q.down.bid
  const per = p + SWING_FEE * p * (1 - p)
  // On chain a share is whole.
  const step = x.chain ? 1 : 100
  const shares = mode === 'buy' ? Math.floor((dollars / per) * step) / step : Math.floor(Math.min(dollars, held?.[side] ?? 0) * step) / step
  const fee = swingFee(shares, p)
  const go = async () => {
    setBusy(true); setError(null)
    const r = mode === 'buy'
      ? await x.act(`Swing buy ${side} $${dollars} ${w.key}`, dollars, { kind: 'swingBuy', w, q, side, dollars })
      : await x.act(`Swing sell ${side} ${shares} ${w.key}`, 0, { kind: 'swingSell', w, q, side, shares })
    setBusy(false)
    if (!r.ok) setError(r.message)
  }
  return (
    <section aria-label="Buy" className="puff rounded-[24px] p-5">
      <div className="flex items-center justify-between">
        <div role="tablist" aria-label="Buy or sell" className="flex gap-4">
          {(['buy', 'sell'] as const).map((m) => (
            <button key={m} role="tab" aria-selected={mode === m} onClick={() => { setMode(m); setAmount(m === 'buy' ? '10' : String(held?.[side] ?? 0)) }}
              className={clsx('text-[17px] font-medium capitalize', mode === m ? 'text-ink' : 'text-dim')}>{m}</button>
          ))}
        </div>
        <span className="text-[13px] text-muted">{q.paused ? q.reason : `Fee ${(SWING_FEE * 100).toFixed(0)}% × p × (1-p)`}</span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2">
        {(['up', 'down'] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} aria-pressed={side === s}
            className={clsx('h-14 rounded-[14px] text-[17px] font-semibold tabular-nums transition-colors',
              side === s ? (s === 'up' ? 'pill-yes' : 'pill-no') : s === 'up' ? 'bg-up/[0.08] text-up' : 'bg-down/[0.08] text-down')}>
            {s === 'up' ? 'Up' : 'Down'} {Math.round((mode === 'buy' ? (s === 'up' ? q.up.ask : q.down.ask) : s === 'up' ? q.up.bid : q.down.bid) * 100)}¢
          </button>
        ))}
      </div>
      <label htmlFor="swing-amount" className="mt-5 block text-[13px] text-muted">{mode === 'buy' ? 'Amount' : 'Shares'}</label>
      <div className="well mt-1.5 flex items-center rounded-[14px] px-4">
        {mode === 'buy' && <span className="text-[22px] text-dim">$</span>}
        <input id="swing-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
          className="h-14 min-w-0 flex-1 bg-transparent px-1 text-[24px] font-medium tabular-nums outline-none" />
      </div>
      {mode === 'buy' && (
        <div className="mt-2 flex gap-1.5">
          {ADD.map((n) => <button key={n} onClick={() => setAmount(String(dollars + n))} className="pill h-8 flex-1 rounded-full text-[13px] font-medium">+${n}</button>)}
          <button onClick={() => setAmount(String(Math.floor(x.chain ? health(x.acct, x.fs).free : x.acct.cash)))} className="pill h-8 flex-1 rounded-full text-[13px] font-medium">Max</button>
        </div>
      )}
      <dl className="mt-4 space-y-1.5 text-[14px]">
        <div className="flex justify-between"><dt className="text-muted">Shares</dt><dd className="tabular-nums">{shares.toLocaleString()}</dd></div>
        <div className="flex justify-between"><dt className="text-muted">Fee</dt><dd className="tabular-nums">{money(fee)}</dd></div>
        {mode === 'buy'
          ? <div className="flex justify-between text-[16px]"><dt className="text-second">To win</dt><dd className="font-semibold tabular-nums text-up">{money(shares)}</dd></div>
          : <div className="flex justify-between text-[16px]"><dt className="text-second">You get</dt><dd className="font-semibold tabular-nums">{money(shares * p - fee)}</dd></div>}
      </dl>
      {error && <p role="alert" className="mt-3 text-[14px] text-down">{error}</p>}
      <button disabled={busy || q.paused || shares < 0.01} onClick={() => void go()}
        className={clsx('mt-4 h-14 w-full rounded-[14px] text-[17px] font-semibold disabled:opacity-50', side === 'up' ? 'pill-yes' : 'pill-no')}>
        {busy ? (x.session && !x.chain ? 'Signing' : 'Check Solflare') : `${mode === 'buy' ? 'Buy' : 'Sell'} ${side === 'up' ? 'Up' : 'Down'}`}
      </button>
      <p className="mt-2 text-center text-[12px] text-dim">{x.chain ? 'Paid from your wallet’s gUSDC. Each Swing order asks Solflare.' : x.session ? 'One-tap: signed in this browser' : 'Each order asks Solflare. Turn on one-tap above to skip it.'}</p>
      <p className="mt-3 text-[12px] leading-snug text-muted">Up if the {x.fs.twapS}s average at the end is at or above the price to beat (a tie is Up). Each winning share pays $1. If the Feed can’t price the start or end, both sides pay 50¢.</p>
    </section>
  )
}

function Holdings() {
  const x = useExchange()
  const list = x.acct.swing.filter((h) => h.up + h.down > 0.0001 || h.paid !== null).slice(0, 8)
  if (!list.length) return null
  return (
    <section aria-label="Your windows" className="flat rounded-[20px] p-4">
      <p className="text-[13px] text-muted">Your windows</p>
      <ul className="mt-2 divide-y divide-line">
        {list.map((h) => <HoldRow key={h.key} h={h} />)}
      </ul>
    </section>
  )
}

function HoldRow({ h }: { h: Hold }) {
  const x = useExchange()
  const f = x.fs.feeds.find((y) => y.result === h.result)
  const open = h.outcome === null
  return (
    <li className="flex items-center justify-between gap-3 py-2.5 text-[14px]">
      <div className="min-w-0">
        <p className="truncate font-medium">{f?.short} {hhmm(h.start, x.fs.windowS < 60)}</p>
        <p className="text-[12px] text-muted tabular-nums">
          {h.up > 0 && `${h.up.toLocaleString()} Up `}{h.down > 0 && `${h.down.toLocaleString()} Down `}· cost {money(h.cost)}
        </p>
      </div>
      {x.chain && !open && h.paid === null && h.up + h.down > 0 ? (
        // Paid into the balance automatically within a few seconds; the button is there if the payout is slow.
        <span className="flex shrink-0 items-center gap-2 text-[12px] tabular-nums">
          <span className="text-muted">{h.outcome === 'void' ? 'Void' : h.outcome === 'up' ? 'Up' : 'Down'} · paying {money(h.outcome === 'void' ? (h.up + h.down) / 2 : h.outcome === 'up' ? h.up : h.down)}</span>
          <button onClick={() => void x.act(`collect ${h.key}`, 0, { kind: 'collect', key: h.key })} className="pill h-7 rounded-full px-2.5 font-medium">Now</button>
        </span>
      ) : (
        <span className={clsx('shrink-0 text-right tabular-nums', open ? 'text-muted' : (h.paid ?? 0) >= h.cost ? 'text-up' : 'text-down')}>
          {open ? (x.fs.now < h.end ? `ends ${clock(h.end - x.fs.now)}` : 'Resolving') : `${h.outcome === 'void' ? 'Void' : h.outcome === 'up' ? 'Up' : 'Down'} · ${money((h.paid ?? 0) - h.cost, true)}`}
        </span>
      )}
    </li>
  )
}
