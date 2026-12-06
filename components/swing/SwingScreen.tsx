'use client'

// Swing: five-minute Up or Down windows run the way Polymarket runs its crypto
// Up/Down markets (docs/contracts.md §5), on one number for the whole game: the
// Momentum line, the home side's win chance plus half the draw, from the middle
// of the venues (the share in lib/sim/feed.ts). 100 is a home win, 50 a draw,
// 0 an away win, so the two teams' numbers always add up to 100.
//
// Kept to one question a window: which team gains by the end of it? Up is the
// home side gaining, Down the away side, and the screen says team names, not
// Up, Down or the line's figures: who is ahead in words, the clock and the line's
// path against its start. Pick a team, an amount, buy; in a window's last
// stretch a buy goes into the next one. The rules sit behind "How Swing works".

import clsx from 'clsx'
import { useMemo, useState } from 'react'
import type { Game } from '@/lib/model/types'
import type { Point } from '@/lib/model/series'
import { feedOf, health, isTie, swingCall, swingFee, windowAt, money, SWING_FEE, type Hold, type Quote, type Window } from '@/lib/sim/exchange'
import type { Feed } from '@/lib/sim/feed'
import { VENUE_LABEL } from '@/lib/model/types'
import { useSize } from '../screens/charts'
import { useGame } from '../screens/data'
import { sidesOf } from '../screens/home'
import { VenueIcon } from '../ui'
import { useExchange } from '../trade/exchange'
import { AccountCard, Choice, clock, FeedBadge, GameBar, textAction, Toast } from '../trade/parts'

/** Clock time; with seconds when windows are shorter than a minute (a replay). */
const hhmm = (t: number, secs = false) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(secs ? { second: '2-digit' as const } : {}) })
/** The line as the screen says it: 40.2, out of 100. */
const ln = (p: number | null) => (p === null ? '-' : (p * 100).toFixed(1))
/** Up is the home side gaining, Down the away side. */
const SIDE_TEAM = { up: 'home', down: 'away' } as const
const minutes = (s: number) => (s < 60 ? `${s} seconds` : `${Math.round(s / 60)} minutes`)

export function SwingScreen() {
  const x = useExchange()
  const feed = x.fs.share
  const secs = x.fs.windowS < 60
  const cur = windowAt(x.fs, 'share')
  const next = windowAt(x.fs, 'share', cur.end)
  // Near the end a buy goes into the next window: too late to call this one.
  const late = cur.end - x.fs.now <= Math.min(30, x.fs.windowS * 0.15)
  const w = late ? next : cur

  return (
    <div>
      <GameBar />
      <Toast />
      {/*
        Three rows, each a pair of cards the same height: the window and the
        buy box, past windows and yours, the line and the balance. On a phone
        it's one column in the order you'd use it.
      */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section aria-label="Swing window" className="puff flex min-w-0 flex-col rounded-[24px] p-5 lg:col-start-1 lg:row-start-1">
          <WindowCard feed={feed} w={cur} q={x.quote(cur)} />
        </section>
        <section aria-label="Buy" className="puff flex flex-col rounded-[24px] p-5 lg:col-start-2 lg:row-start-1">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-[20px] font-medium tracking-tight">Pick a side</h2>
            <p className="text-[13px] text-muted tabular-nums">{late ? `Next window, ${hhmm(next.start, secs)} to ${hhmm(next.end, secs)}` : `Until ${hhmm(cur.end, secs)}`}</p>
          </div>
          <BuyBox w={w} q={x.quote(w)} />
        </section>
        <div className="lg:col-start-2 lg:row-start-2"><Holdings /></div>
        <div className="lg:col-start-2 lg:row-start-3 [&>section]:h-full"><AccountCard /></div>
        <div className="min-w-0 lg:col-start-1 lg:row-start-2"><History cur={cur} /></div>
        <div className="min-w-0 lg:col-start-1 lg:row-start-3"><LineSource feed={feed} /></div>
      </div>
    </div>
  )
}

/** Where the window stands now: which team is ahead of the start, or level. */
function standing(g: Game, beat: number | null, live: number | null, from: string) {
  if (beat === null || live === null) return { head: 'Starting', tone: 'text-ink', sub: 'The start is set as the window opens.' }
  const call = swingCall(beat, live)
  if (call === 'tie') return { head: 'No change yet', tone: 'text-ink', sub: `Level since ${from}. If it ends level, every share pays back 50¢.` }
  const d = Math.round((live - beat) * 1000) / 10
  const t = d > 0 ? g.home.short : g.away.short
  return { head: `${t} ahead`, tone: d > 0 ? 'text-up' : 'text-down', sub: `${t}’s chances up ${Math.abs(d).toFixed(1)} since ${from}` }
}

/** The window as it plays: one question, who is ahead with the clock, and the line against where it started. */
function WindowCard({ feed, w, q }: { feed: Feed; w: Window; q: Quote }) {
  const x = useExchange()
  const { game: g } = useGame()
  const secs = x.fs.windowS < 60
  const left = w.end - x.fs.now
  const pts = useMemo(() => feed.line.filter(([t]) => t >= w.start - x.fs.windowS), [feed.line, w.start, x.fs.windowS])
  const s = standing(g, q.beat, q.live, hhmm(w.start, secs))
  return (
    <>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[24px] font-medium leading-tight tracking-tight">Who gains by {hhmm(w.end, secs)}?</h1>
          <p className="mt-1.5 text-[15px] leading-snug text-second">
            Back {g.home.short} if their chances rise in the next {minutes(x.fs.windowS)}, {g.away.short} if they fall.
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[28px] font-medium leading-none tracking-tight tabular-nums">{clock(left)}</p>
          <div className="ml-auto mt-2 h-1 w-20 overflow-hidden rounded-full bg-track" aria-hidden>
            <div className="h-full rounded-full bg-accent transition-[width] duration-1000 ease-linear" style={{ width: `${Math.min(100, (1 - left / x.fs.windowS) * 100)}%` }} />
          </div>
        </div>
      </div>

      <div className="mt-6" role="status" aria-live="polite">
        <p className={clsx('text-[44px] font-semibold leading-none tracking-[-0.03em]', s.tone)}>{s.head}</p>
        <p className="mt-2 text-[14px] text-muted tabular-nums">{s.sub}</p>
      </div>
      <WindowChart pts={pts} beat={q.beat} start={w.start} end={w.end} g={g} />
    </>
  )
}

function WindowChart({ pts, beat, start, end, g }: { pts: Point[]; beat: number | null; start: number; end: number; g: Game }) {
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
    <div ref={ref} role="img" aria-label={`The Momentum line this window${beat !== null ? `, started at ${ln(beat)}` : ''}`} className="relative mt-5 min-h-[220px] flex-1 overflow-hidden rounded-[16px] border border-line">
      {view ? (
        <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="absolute inset-0 size-full" aria-hidden>
          <rect x={view.X(start)} y={0} width={Math.max(0, view.X(end) - view.X(start))} height={h} fill="var(--color-accent)" opacity={0.04} />
          {beat !== null && <line x1={0} x2={w} y1={view.Y(beat)} y2={view.Y(beat)} stroke="var(--color-dim)" strokeDasharray="4 5" vectorEffect="non-scaling-stroke" />}
          <path d={view.d} fill="none" stroke={{ up: 'var(--color-up)', down: 'var(--color-down)', tie: 'var(--color-second)', void: 'var(--color-second)' }[swingCall(beat, view.last[1])]} strokeWidth={2.25} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          <line x1={view.X(end)} x2={view.X(end)} y1={0} y2={h} stroke="var(--color-faint)" vectorEffect="non-scaling-stroke" />
          <circle cx={view.X(view.last[0])} cy={view.Y(view.last[1])} r={4} fill="var(--color-accent)" />
        </svg>
      ) : <p className="grid h-full place-items-center text-sm text-muted">The line starts once there are two prices.</p>}
      {view && (
        <>
          <span className="absolute left-3 top-2 text-[12px] font-medium text-up">▲ {g.home.short} gaining</span>
          <span className="absolute bottom-2 left-3 text-[12px] font-medium text-down">▼ {g.away.short} gaining</span>
        </>
      )}
      {view && beat !== null && <span className="absolute right-3 text-[11px] font-medium text-muted" style={{ top: view.Y(beat) - 18 }}>Start</span>}
    </div>
  )
}

/** The last few windows and which team gained each, so a fan sees the rhythm. */
function History({ cur }: { cur: Window }) {
  const x = useExchange()
  const { game: g } = useGame()
  const secs = x.fs.windowS < 60
  const past = useMemo(() => {
    const out: { start: number; call: 'up' | 'down' | 'tie' | null; move: number | null }[] = []
    for (let k = 1; k <= 10; k++) {
      const start = cur.start - k * x.fs.windowS
      const b = x.ctx.twap('share', start), f = x.ctx.twap('share', start + x.fs.windowS)
      const call = swingCall(b, f)
      out.push({ start, call: call === 'void' ? null : call, move: b === null || f === null ? null : f - b })
    }
    return out.reverse()
  }, [x.ctx, cur.start, x.fs.windowS])
  const any = past.some((p) => p.call !== null)
  return (
    <section aria-label="Past windows" className="puff flex h-full flex-col rounded-[24px] p-5">
      <p className="text-[13px] text-muted">{any ? `Who gained, last ${past.length} windows` : 'Who gained'}</p>
      {!any ? <p className="my-auto py-4 text-[15px] text-muted">Each window shows here once it has ended.</p> : (
      <ol className="my-auto grid grid-cols-5 gap-y-4 pt-4 sm:grid-cols-10">
        {past.map((p) => (
          <li key={p.start} className="text-center tabular-nums"
            title={`${hhmm(p.start, secs)}${p.move === null ? '' : `, ${p.move >= 0 ? '+' : ''}${(p.move * 100).toFixed(1)}`}`}>
            <span className={clsx('block text-[15px] font-medium', { up: 'text-up', down: 'text-down', tie: 'text-second', none: 'text-dim' }[p.call ?? 'none'])}>
              {p.call === null ? '·' : p.call === 'tie' ? 'Level' : `${p.call === 'up' ? '▲' : '▼'} ${g[p.call === 'up' ? 'home' : 'away'].code.toUpperCase()}`}
            </span>
            <span className="mt-1 block text-[12px] text-muted">{hhmm(p.start, secs)}</span>
          </li>
        ))}
      </ol>
      )}
    </section>
  )
}

/** Where the line comes from: each venue's own line and the middle of them, which is the one traded. The goal guard shows here. */
function LineSource({ feed }: { feed: Feed }) {
  const x = useExchange()
  const { game: g } = useGame()
  return (
    <section aria-label="The Momentum line" className="puff flex h-full flex-col rounded-[24px] p-5">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13px] text-muted">The Momentum line: the middle of the venues</p>
        <FeedBadge feed={feed} />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2">
        {feed.venues.map((v) => (
          <span key={v.venue} className="flex items-center gap-2 text-[15px]">
            <VenueIcon venue={v.venue} size={20} />
            <span className="text-second">{VENUE_LABEL[v.venue]}</span>
            <span className="font-medium tabular-nums">{ln(v.price)}</span>
          </span>
        ))}
        {!feed.venues.length && <span className="text-[15px] text-muted">No venue is pricing every result right now.</span>}
        <span className="ml-auto flex items-baseline gap-2">
          <span className="text-[13px] text-muted">Line</span>
          <span className="text-[28px] font-medium leading-none tracking-tight tabular-nums">{ln(feed.price)}</span>
        </span>
      </div>
      <div className="mt-auto pt-4" />
      <p className="border-t border-line pt-4 text-[13px] leading-snug text-muted">
        {g.home.short}’s win chance{g.league === 'epl' ? ' plus half the draw' : ''}, out of 100, from each venue’s prices scaled to add up to 100. It ends at 100 if {g.home.short} win{g.league === 'epl' ? ', 50 for a draw' : ''} and 0 if {g.away.short} win.
      </p>
      {feed.status === 'halted' && <p role="status" className="mt-3 text-[14px] leading-snug text-warn">{feed.reason}. Windows wait for the venues to agree again.</p>}
      {x.replay && <p className="mt-2 text-[12px] text-dim">Replay: a {x.fs.twapS}s average and {x.fs.windowS}s windows, so a whole game fits in a few minutes.</p>}
    </section>
  )
}

const AMOUNTS = [5, 10, 25, 50] as const

function BuyBox({ w, q }: { w: Window; q: Quote }) {
  const x = useExchange()
  const { game: g } = useGame()
  const [side, setSide] = useState<'up' | 'down'>('up')
  const [amount, setAmount] = useState('10')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const held = x.acct.swing.find((h) => h.key === w.key)
  const dollars = Number(amount) || 0
  const ask = side === 'up' ? q.up.ask : q.down.ask
  const per = ask + SWING_FEE * ask * (1 - ask)
  // On chain a share is whole.
  const step = x.chain ? 1 : 100
  const shares = Math.floor((dollars / per) * step) / step
  const fee = swingFee(shares, ask)
  const max = Math.floor(x.chain ? health(x.acct, x.fs).free : x.acct.cash)
  const team = g[SIDE_TEAM[side]].short
  // Tiles in the game's own order: left team first.
  const order = sidesOf(g).map((s) => (s === 'home' ? 'up' : 'down') as 'up' | 'down')
  const buy = async () => {
    setBusy(true); setError(null)
    const r = await x.act(`Swing buy ${side} $${dollars} ${w.key}`, dollars, { kind: 'swingBuy', w, q, side, dollars })
    setBusy(false)
    if (!r.ok) setError(r.message)
  }
  return (
    <div className="mt-4 flex flex-1 flex-col">
      {q.paused && q.reason && <p role="status" className="mb-3 text-[14px] leading-snug text-warn">{q.reason}</p>}
      <div className="grid grid-cols-2 gap-2">
        {order.map((s) => {
          const on = side === s
          const p = s === 'up' ? q.up.ask : q.down.ask
          return (
            <button key={s} type="button" onClick={() => setSide(s)} aria-pressed={on}
              className={clsx('flex h-[72px] flex-col items-start justify-center rounded-[16px] px-4 text-left transition-colors',
                on ? (s === 'up' ? 'pill-yes' : 'pill-no') : s === 'up' ? 'bg-up/[0.08] text-up hover:bg-up/[0.12]' : 'bg-down/[0.08] text-down hover:bg-down/[0.12]')}>
              <span className="truncate text-[18px] font-semibold">{g[SIDE_TEAM[s]].short} {s === 'up' ? '▲' : '▼'}</span>
              <span className={clsx('text-[13px] tabular-nums', on ? 'opacity-80' : 'opacity-70')}>{q.paused ? 'Not trading' : `${Math.round(p * 100)}¢`}</span>
            </button>
          )
        })}
      </div>

      <label htmlFor="swing-amount" className="mt-5 block text-[13px] text-muted">Amount</label>
      <div className="mt-1 flex items-baseline border-b border-line pb-1 transition-colors focus-within:border-second">
        <span className="text-[28px] font-medium text-dim">$</span>
        <input id="swing-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
          className="h-12 min-w-0 flex-1 bg-transparent px-1 text-[28px] font-medium tabular-nums outline-none" />
      </div>
      <div className="mt-3 flex items-center justify-between">
        <Choice label="Amount" size="sm" value={AMOUNTS.find((n) => n === dollars) ?? null} onChange={(n) => setAmount(String(n))}
          options={AMOUNTS.map((n) => [n, `$${n}`] as const)} />
        <button type="button" onClick={() => setAmount(String(Math.max(0, max)))} className={clsx(textAction, 'pb-1.5')}>Max</button>
      </div>

      <div className="mt-5 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] text-muted">You get, if {team} gain</p>
          <p className="text-[12px] text-dim tabular-nums">{shares.toLocaleString()} shares at {Math.round(ask * 100)}¢, $1 each if right · fee {money(fee)}</p>
        </div>
        <p className="text-[28px] font-semibold leading-none tracking-tight tabular-nums text-up">{q.paused ? '-' : money(shares)}</p>
      </div>

      {error && <p role="alert" className="mt-3 text-[14px] text-down">{error}</p>}
      <button type="button" disabled={busy || q.paused || shares < 0.01} onClick={() => void buy()}
        className={clsx('mt-4 h-14 w-full rounded-[14px] text-[17px] font-semibold disabled:opacity-50', side === 'up' ? 'pill-yes' : 'pill-no')}>
        {busy ? (x.session ? 'Signing' : 'Check Solflare') : !x.wallet ? 'Connect Solflare' : `Back ${team} · ${money(dollars)}`}
      </button>
      <p className="mt-2 text-center text-[12px] text-dim">{x.session ? 'One-tap is on: no popup.' : 'Solflare asks to approve each order. One-tap skips that.'}</p>

      {held && held.outcome === null && held.up + held.down > 0 && <CashOut w={w} q={q} held={held} />}

      <div className="mt-auto pt-4" />
      <details className="group border-t border-line pt-3">
        <summary className="cursor-pointer list-none text-[13px] font-medium text-second marker:hidden hover:text-ink">
          How Swing works <span className="text-dim group-open:hidden">+</span>
        </summary>
        <ul className="mt-2 space-y-1.5 text-[13px] leading-snug text-muted">
          <li>Every {minutes(x.fs.windowS)} a new window opens. Back {g.home.short} if you think their chances rise by the end of it, {g.away.short} if you think they fall. If they end level (within 0.05), every share pays back 50¢.</li>
          <li>Each share you hold on the right side pays $1 into your balance when the window ends. The wrong side pays nothing. You can cash out before the end.</li>
          <li>The chances are one number for the game, the Momentum line: {g.home.short}’s win chance{g.league === 'epl' ? ' plus half the draw' : ''}, out of 100, from the middle of Polymarket, Kalshi and World, averaged over {x.fs.twapS} seconds. If it can’t be set, every share pays 50¢.</li>
          <li>Fee: {(SWING_FEE * 100).toFixed(0)}% × price × (1 - price), the most at 50¢.</li>
        </ul>
      </details>
    </div>
  )
}

/** A side in words: the team it backs on the line, or Up and Down on an older window on one result. */
function sideName(g: Game, h: Pick<Hold, 'result'>, s: 'up' | 'down'): string {
  return h.result === 'share' ? g[SIDE_TEAM[s]].short : s === 'up' ? 'Up' : 'Down'
}

/** Shares already held in this window, and selling them back before the end. */
function CashOut({ w, q, held }: { w: Window; q: Quote; held: Hold }) {
  const x = useExchange()
  const { game: g } = useGame()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sides = (['up', 'down'] as const).filter((s) => held[s] > 0)
  const worth = sides.reduce((sum, s) => sum + held[s] * (s === 'up' ? q.up.bid : q.down.bid) - swingFee(held[s], s === 'up' ? q.up.bid : q.down.bid), 0)
  const sell = async () => {
    setBusy(true); setError(null)
    for (const s of sides) {
      const r = await x.act(`Swing sell ${s} ${held[s]} ${w.key}`, 0, { kind: 'swingSell', w, q, side: s, shares: held[s] })
      if (!r.ok) { setError(r.message); break }
    }
    setBusy(false)
  }
  return (
    <div className="mt-4 border-t border-line pt-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[14px] font-medium tabular-nums">You hold {sides.map((s) => `${held[s].toLocaleString()} ${sideName(g, held, s)}`).join(' and ')}</p>
          <p className="text-[13px] text-muted tabular-nums">Paid {money(held.cost)}{q.paused ? '' : ` · sells now for ${money(worth)}`}</p>
        </div>
        <button type="button" disabled={busy || q.paused} onClick={() => void sell()} className={textAction}>{busy ? 'Selling' : 'Cash out'}</button>
      </div>
      {error && <p role="alert" className="mt-2 text-[13px] text-down">{error}</p>}
    </div>
  )
}

/** The newest few here, so this card stays the height of the one beside it; the rest behind Show all. */
const HOLDS_SHOWN = 3

function Holdings() {
  const x = useExchange()
  const [all, setAll] = useState(false)
  const list = x.acct.swing.filter((h) => h.up + h.down > 0.0001 || h.paid !== null)
  const shown = all ? list : list.slice(0, HOLDS_SHOWN)
  return (
    <section aria-label="Your windows" className="puff flex h-full flex-col rounded-[24px] p-5">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13px] text-muted">Your windows</p>
        {list.length > HOLDS_SHOWN && <button type="button" onClick={() => setAll(!all)} className={textAction}>{all ? 'Show fewer' : `Show all ${list.length}`}</button>}
      </div>
      {list.length ? (
        <ul className="mt-2 divide-y divide-line">
          {shown.map((h) => <HoldRow key={h.key} h={h} />)}
        </ul>
      ) : <p className="my-auto py-4 text-[15px] text-muted">Back a team and your window shows here.</p>}
    </section>
  )
}

function HoldRow({ h }: { h: Hold }) {
  const x = useExchange()
  const { game: g } = useGame()
  const f = feedOf(x.fs, h.result)
  const open = h.outcome === null
  const won = h.outcome === 'void' ? (h.up + h.down) / 2 : h.outcome === 'up' ? h.up : h.down
  const verdict = isTie(h) ? 'Level, 50¢ back' : h.outcome === 'void' ? 'Void' : h.outcome ? `${sideName(g, h, h.outcome)} won` : ''
  return (
    <li className="flex items-center justify-between gap-3 py-2.5 text-[14px]">
      <div className="min-w-0">
        <p className="truncate font-medium">{h.result === 'share' ? 'Swing' : f?.label ?? h.result} · {hhmm(h.start, x.fs.windowS < 60)}</p>
        <p className="text-[12px] text-muted tabular-nums">
          {[h.up > 0 && `${h.up.toLocaleString()} ${sideName(g, h, 'up')}`, h.down > 0 && `${h.down.toLocaleString()} ${sideName(g, h, 'down')}`].filter(Boolean).join(', ')} · paid {money(h.cost)}
        </p>
      </div>
      {x.chain && !open && h.paid === null && h.up + h.down > 0 ? (
        // Paid into the balance automatically within a few seconds; the button is there if the payout is slow.
        <span className="flex shrink-0 items-center gap-3 text-[12px] tabular-nums">
          <span className="text-muted">{verdict} · paying {money(won)}</span>
          <button type="button" onClick={() => void x.act(`collect ${h.key}`, 0, { kind: 'collect', key: h.key })} className={textAction}>Collect now</button>
        </span>
      ) : (
        <span className={clsx('shrink-0 text-right tabular-nums', open ? 'text-muted' : (h.paid ?? 0) >= h.cost ? 'text-up' : 'text-down')}>
          {open ? (x.fs.now < h.end ? `ends in ${clock(h.end - x.fs.now)}` : 'Deciding') : `${verdict} · ${money((h.paid ?? 0) - h.cost, true)}`}
        </span>
      )}
    </li>
  )
}
