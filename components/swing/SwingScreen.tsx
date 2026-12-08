'use client'

// Swing: five-minute Up or Down windows run the way Polymarket runs its crypto
// Up/Down markets (docs/contracts.md §5), on one number for the whole game: the
// Momentum line, the home side's win chance plus half the draw, from the middle
// of the venues (the share in lib/sim/feed.ts). 100 is a home win, 50 a draw,
// 0 an away win, so the two teams' numbers always add up to 100.
//
// Kept to one question a window: which team gains by the end of it? Up is the
// home side gaining, Down the away side, and the screen says team names, not
// Up or Down: who is ahead in words, the clock and the line's path against the
// price to beat. That is the line at the start plus the clock's drift, how far it
// would move in the window with no score (lib/sim/drift.ts): a leading side's
// chances rise as time runs out, so they have to gain more than that to win the
// window, and the screen says what the clock added. Pick a team, an amount, buy; in a window's last
// stretch a buy goes into the next one. The rules float over the page from "How Swing works".
// Live, windows run from kickoff until late in the game (lib/model/swingHours.ts);
// outside those hours, with no window running, the page says when they start or
// that they're over. A replay keeps them open throughout.
//
// Nothing here changes size as data loads or a state comes and goes: every
// message has a slot that is always there (the note under the buy button, the
// Cash out row, three rows of your windows, ten past windows), so the cards
// never jump.

import clsx from 'clsx'
import { useMemo, useState, type ReactNode } from 'react'
import type { Game } from '@/lib/model/types'
import type { Point } from '@/lib/model/series'
import { beatOf, feedOf, health, isTie, swingCall, swingFee, windowAt, money, SWING_FEE, type Hold, type Quote, type Window } from '@/lib/sim/exchange'
import type { Feed } from '@/lib/sim/feed'
import { VENUE_LABEL } from '@/lib/model/types'
import { swingClosed, swingPhase } from '@/lib/model/swingHours'
import { windowOf } from '@/lib/chain/view'
import { LineChart } from '../screens/charts'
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
/** Under this the clock's drift isn't worth saying (it shows as 0.0). */
const NO_DRIFT = 0.0005
/** What the clock did to the price to beat, in words: "(the clock adds 1.7)". */
const clockNote = (drift: number | null) =>
  drift === null || Math.abs(drift) < NO_DRIFT ? '' : ` (the clock ${drift > 0 ? 'adds' : 'takes off'} ${Math.abs(drift * 100).toFixed(1)})`
/** The one-line ask under the window's question. */
const ask = (g: Game, beat: number | null) =>
  `Back ${g.home.short} if their chances end above ${beat === null ? 'the price to beat' : ln(beat)}, ${g.away.short} if below.`

export function SwingScreen() {
  const x = useExchange()
  const feed = x.fs.share
  const secs = x.fs.windowS < 60
  const cur = windowAt(x.fs, 'share')
  const next = windowAt(x.fs, 'share', cur.end)
  // Near the end a buy goes into the next window: too late to call this one.
  const late = cur.end - x.fs.now <= Math.min(30, x.fs.windowS * 0.15)
  const w = late ? next : cur
  // Outside Swing hours a window trades only if it was opened in them (the bot
  // decides, on chain); the simulation opens none.
  const { game: g } = useGame()
  const shut = x.replay ? null : swingClosed(swingPhase(g, x.fs.now * 1000), g)
  const runs = (v: Window) => !shut || (x.chain && !!windowOf(x.cg, v)?.market)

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
          {runs(cur) ? <WindowCard feed={feed} w={cur} q={x.quote(cur)} /> : <Closed feed={feed} msg={shut!} />}
        </section>
        <section aria-label="Buy" className="puff flex flex-col rounded-[24px] p-5 lg:col-start-2 lg:row-start-1">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-[20px] font-medium tracking-tight">Pick a side</h2>
            {runs(w) && <p className="text-[13px] text-muted tabular-nums">{late ? `Next window, ${hhmm(next.start, secs)} to ${hhmm(next.end, secs)}` : `Until ${hhmm(cur.end, secs)}`}</p>}
          </div>
          {/* Outside Swing hours the same box, not trading, so the card keeps its shape. */}
          <BuyBox w={w} q={runs(w) ? x.quote(w) : { ...x.quote(w), paused: true, reason: `${runs(cur) ? 'That was the last window for now. ' : ''}${shut!.detail}` }} />
        </section>
        <div className="lg:col-start-2 lg:row-start-2"><Holdings /></div>
        <div className="lg:col-start-2 lg:row-start-3 [&>section]:h-full"><AccountCard /></div>
        <div className="min-w-0 lg:col-start-1 lg:row-start-2"><History cur={cur} /></div>
        <div className="min-w-0 lg:col-start-1 lg:row-start-3"><LineSource feed={feed} /></div>
      </div>
    </div>
  )
}

/** No window running: when Swing opens, or that it's over for this game. Laid out as WindowCard, so the card doesn't change shape. */
function Closed({ feed, msg }: { feed: Feed; msg: { title: string; head: string; detail: string } }) {
  const x = useExchange()
  const { game: g } = useGame()
  // The last two windows' worth; if that's under two points (a quiet market before kickoff), the whole line it has.
  const pts = useMemo(() => {
    const recent = feed.line.filter(([t]) => t >= x.fs.now - 2 * x.fs.windowS)
    return recent.length >= 2 ? recent : feed.line
  }, [feed.line, x.fs.now, x.fs.windowS])
  return (
    <>
      <div className="min-w-0">
        <h1 className="text-[24px] font-medium leading-tight tracking-tight">{msg.title}</h1>
        <p className="mt-1.5 text-[15px] leading-snug text-second">{ask(g, null)}</p>
      </div>
      <div className="mt-6" role="status" aria-live="polite">
        <p className="text-[44px] font-semibold leading-none tracking-[-0.03em] text-second">{msg.head}</p>
        <p className="mt-2 min-h-[2lh] text-[14px] text-muted">{msg.detail}</p>
      </div>
      <WindowChart pts={pts} beat={null} start={x.fs.now} end={x.fs.now} g={g} />
    </>
  )
}

/** Where the window stands now: which team is ahead of the price to beat, or level with it. */
function standing(g: Game, beat: number | null, drift: number | null, live: number | null, end: number) {
  // The game ended inside the window: the program decides it on the final result, so say who that favours.
  if (g.status === 'final' && beat !== null && live !== null) {
    const call = swingCall(beat, live)
    return {
      head: 'Game over', tone: 'text-ink',
      sub: `The final result decides this window: ${call === 'tie' ? 'level, so every share pays back 50¢' : `${live > beat ? g.home.short : g.away.short} gained`}. It pays out at ${hhmm(end)}.`,
    }
  }
  if (beat === null || live === null) return { head: 'Starting', tone: 'text-ink', sub: 'The price to beat is set as the window opens.' }
  const line = `Price to beat ${ln(beat)}${clockNote(drift)} · now ${ln(live)}`
  const call = swingCall(beat, live)
  if (call === 'tie') return { head: 'Level', tone: 'text-ink', sub: `${line}. If it ends level, every share pays back 50¢.` }
  const up = live > beat
  return { head: `${up ? g.home.short : g.away.short} ahead`, tone: up ? 'text-up' : 'text-down', sub: line }
}

/** The window as it plays: one question, who is ahead with the clock, and the line against where it started. */
function WindowCard({ feed, w, q }: { feed: Feed; w: Window; q: Quote }) {
  const x = useExchange()
  const { game: g } = useGame()
  const secs = x.fs.windowS < 60
  const left = w.end - x.fs.now
  // The line the window is decided on: its average over the last minute (the
  // TWAP), from the window's start to now, ending on the figure the headline
  // uses. The raw line is jumpier and can sit the other side of the price to
  // beat, which would have the chart and the words disagree.
  const step = Math.max(1, Math.round(x.fs.windowS / 100))
  const tick = Math.floor(x.fs.now / step)
  const pts = useMemo((): Point[] => {
    const out: Point[] = []
    const to = Math.min(tick * step, w.end)
    for (let t = w.start; t <= to; t += step) { const v = x.ctx.twap('share', t); if (v !== null) out.push([t, v]) }
    if (q.live === null || !out.length) return out
    // On devnet the figure is the chain's own average, a touch off the one worked out here: ease the
    // last few points onto it rather than end on a jump.
    const off = q.live - out.at(-1)![1], n = Math.min(6, out.length)
    for (let i = 0; i < n; i++) { const k = out.length - n + i; out[k] = [out[k]![0], out[k]![1] + off * ((i + 1) / n)] }
    if (out.length < 2) out.unshift([w.start - step, out[0]![1]])
    return out
  // eslint-disable-next-line react-hooks/exhaustive-deps -- tick stands for now, rounded to a step
  }, [x.ctx, w.start, w.end, step, tick, q.live])
  const s = standing(g, q.beat, q.drift, q.live, w.end)
  return (
    <>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[24px] font-medium leading-tight tracking-tight">Who gains by {hhmm(w.end, secs)}?</h1>
          <p className="mt-1.5 text-[15px] leading-snug text-second">{ask(g, q.beat)}</p>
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
        <p className="mt-2 min-h-[2lh] text-[14px] text-muted tabular-nums">{s.sub}</p>
      </div>
      <WindowChart pts={pts} beat={q.beat} start={w.start} end={w.end} g={g} />
    </>
  )
}

/**
 * The window's line against the price to beat: green while the home side is
 * ahead of it, red while the away side is. The axis runs to the window's end,
 * so the line fills in as the window plays.
 */
function WindowChart({ pts, beat, start, end, g }: { pts: Point[]; beat: number | null; start: number; end: number; g: Game }) {
  const call = pts.length ? swingCall(beat, pts.at(-1)![1]) : 'void'
  const stroke = { up: 'var(--color-up)', down: 'var(--color-down)', tie: 'var(--color-second)', void: 'var(--color-accent)' }[call]
  const open = end > start
  return (
    <LineChart pts={pts} fmt={ln} tick={(v, step) => (v * 100).toFixed(step < 0.01 ? 1 : 0)} stroke={stroke} minSpan={0.01}
      until={open ? end : undefined} split={beat ?? undefined}
      levels={beat === null ? [] : [{ v: beat, label: 'Price to beat', color: 'var(--color-second)' }]}
      corners={{ top: <span className="text-up">{g.home.short} gaining</span>, bottom: <span className="text-down">{g.away.short} gaining</span> }}
      label={`The Momentum line this window${beat !== null ? `, price to beat ${ln(beat)}` : ''}`} className="mt-5 min-h-[260px] flex-1" />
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
      const w = { key: `share:${start}`, result: 'share' as const, start, end: start + x.fs.windowS }
      // Decided on chain: what the window paid. Otherwise worked out the same way from the line.
      const m = x.chain ? windowOf(x.cg, w)?.market : null
      const decided = m && m.status !== 0 ? ([null, 'up', 'down', 'tie'] as const)[m.status] ?? null : undefined
      const { beat } = beatOf(x.ctx, 'share', start)
      const f = x.ctx.twap('share', w.end)
      const call = decided !== undefined ? decided : swingCall(beat, f)
      out.push({ start, call: call === 'void' ? null : call, move: beat === null || f === null ? null : f - beat })
    }
    return out.reverse()
  }, [x.ctx, x.chain, x.cg, cur.start, x.fs.windowS])
  // Always ten tiles, blank until a window has a result, stretched to fill the card beside your windows.
  return (
    <section aria-label="Past windows" className="puff flex h-full flex-col rounded-[24px] p-5">
      <p className="text-[13px] text-muted">Who gained, last {past.length} windows</p>
      <ol className="mt-4 grid min-h-[150px] flex-1 grid-cols-5 gap-2 sm:grid-cols-10">
        {past.map((p) => (
          <li key={p.start} className="flex flex-col tabular-nums"
            title={`${hhmm(p.start, secs)}${p.move === null ? '' : `, ${p.move >= 0 ? '+' : ''}${(p.move * 100).toFixed(1)} against the price to beat`}`}>
            <span className={clsx('flex flex-1 flex-col items-center justify-center rounded-[12px] px-1 py-3 text-center',
              { up: 'bg-up/[0.12] text-up', down: 'bg-down/[0.12] text-down', tie: 'bg-tint/[0.06] text-second', none: 'bg-tint/[0.03] text-dim' }[p.call ?? 'none'])}>
              <span className="text-[15px] font-semibold">{p.call === null ? '-' : p.call === 'tie' ? 'Level' : g[p.call === 'up' ? 'home' : 'away'].code.toUpperCase()}</span>
              {p.move !== null && p.call !== null && <span className="mt-0.5 text-[12px] opacity-80">{p.move >= 0 ? '+' : ''}{(p.move * 100).toFixed(1)}</span>}
            </span>
            <span className="mt-1.5 text-center text-[12px] text-muted">{hhmm(p.start, secs)}</span>
          </li>
        ))}
      </ol>
    </section>
  )
}

/**
 * Where the line comes from: each venue's own line and the middle of them,
 * which is the one traded, as a row of figures that fills the card. What the
 * line is sits behind the i. A halt (the goal guard) shows under the figures.
 */
function LineSource({ feed }: { feed: Feed }) {
  const x = useExchange()
  const { game: g } = useGame()
  const spread = feed.spread !== null && feed.venues.length > 1 ? feed.spread : null
  // The line as one big figure, then each venue as a row under it: the card reads top to
  // bottom whatever height the row beside it gives it.
  return (
    <section aria-label="The Momentum line" className="puff flex h-full flex-col rounded-[24px] p-5">
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-[13px] text-muted">
          The Momentum line
          <Info>
            {g.home.short}’s win chance{g.league === 'epl' ? ' plus half the draw' : ''}, out of 100, from each venue’s prices scaled to add up to 100. It ends at 100 if {g.home.short} win{g.league === 'epl' ? ', 50 for a draw' : ''} and 0 if {g.away.short} win. A window is decided on its average over the last minute.
            {x.replay && <> Replay: a {x.fs.twapS}s average and {x.fs.windowS}s windows, so a whole game fits in a few minutes.</>}
          </Info>
        </p>
        <FeedBadge feed={feed} />
      </div>
      <p className="mt-3 text-[44px] font-semibold leading-none tracking-[-0.03em] tabular-nums">{ln(feed.price)}</p>
      <p className="mt-2 text-[13px] text-muted tabular-nums">
        The middle of {feed.venues.length ? feed.venues.length : 'the'} venues{spread !== null ? `, ${ln(spread)} apart` : ''}
      </p>
      <ul className="mt-auto divide-y divide-line pt-4">
        {feed.venues.map((v) => (
          <li key={v.venue} className="flex items-center gap-3 py-2.5">
            <VenueIcon venue={v.venue} size={18} />
            <span className="text-[15px] text-second">{VENUE_LABEL[v.venue]}</span>
            <span className="ml-auto text-[12px] text-dim tabular-nums">{v.readAt !== undefined && !x.replay ? ago(x.fs.now - v.readAt) : ''}</span>
            <span className="w-14 text-right text-[17px] font-medium tabular-nums">{ln(v.price)}</span>
          </li>
        ))}
        {!feed.venues.length && <li className="py-2.5 text-[15px] text-muted">No venue is pricing every result right now.</li>}
      </ul>
      <p role="status" className="mt-2 min-h-[2lh] text-[13px] leading-snug text-warn">{feed.status === 'halted' ? `${feed.reason}. Windows wait for the venues to agree again.` : ''}</p>
    </section>
  )
}

const ago = (s: number) => (s < 1 ? 'now' : s < 90 ? `${Math.round(s)} s ago` : `${Math.round(s / 60)} min ago`)

/** A small i that shows a note on hover or focus. */
function Info({ children }: { children: ReactNode }) {
  return (
    <span className="group relative inline-flex">
      <button type="button" aria-label="What is this?" className="grid size-[18px] place-items-center rounded-full text-[11px] font-semibold text-muted ring-1 ring-faint transition-colors hover:text-ink hover:ring-second focus-visible:text-ink">i</button>
      <span role="tooltip" className="pointer-events-none invisible absolute left-1/2 top-full z-40 mt-2 w-[300px] -translate-x-1/2 rounded-[12px] bg-raised px-3.5 py-3 text-[13px] leading-snug text-second opacity-0 shadow-lg ring-1 ring-tint/10 transition-opacity group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
        {children}
      </span>
    </span>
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

      <button type="button" disabled={busy || q.paused || shares < 0.01} onClick={() => void buy()}
        className={clsx('mt-4 h-14 w-full rounded-[14px] text-[17px] font-semibold disabled:opacity-50', side === 'up' ? 'pill-yes' : 'pill-no')}>
        {busy ? (x.session ? 'Signing' : 'Check your wallet') : !x.wallet ? 'Connect wallet' : `Back ${team} · ${money(dollars)}`}
      </button>
      {/* One slot, two lines tall, for whichever matters most: the error, why it's not trading, or how signing works. */}
      <p role={error ? 'alert' : 'status'} className={clsx('mt-2 min-h-[2lh] text-center text-[12px] leading-snug', error ? 'text-down' : q.paused && q.reason ? 'text-warn' : 'text-dim')}>
        {error ?? (q.paused && q.reason ? q.reason : x.session ? 'One-tap is on: no popup.' : 'Your wallet asks to approve each order. One-tap skips that.')}
      </p>

      <CashOut w={w} q={q} held={held && held.outcome === null && held.up + held.down > 0 ? held : null} />

      <div className="mt-auto pt-4" />
      {/* The rules float over the page on hover or focus (a tap on a phone), so nothing beside them changes height. */}
      <div className="group relative border-t border-line pt-3">
        <button type="button" aria-describedby="swing-rules" className="text-[13px] font-medium text-second hover:text-ink focus-visible:text-ink">
          How Swing works <span className="text-dim">?</span>
        </button>
        <div id="swing-rules" role="tooltip" className="puff invisible absolute bottom-full left-0 z-30 mb-2 w-full rounded-[18px] p-4 opacity-0 transition-opacity duration-150 group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
          <ul className="space-y-1.5 text-[13px] leading-snug text-muted">
            <li>Every {minutes(x.fs.windowS)} a new window opens. Back {g.home.short} if you think their chances end above the price to beat, {g.away.short} if below. If they end level with it (within 0.05), every share pays back 50¢.</li>
            <li>The price to beat is where the chances start, plus what the clock alone would do to them in the window. A side that’s ahead gains a little every minute nobody scores, so they have to gain more than that. Either side can win any window, however the game is going.</li>
            <li>Each share you hold on the right side pays $1 into your balance when the window ends. The wrong side pays nothing. You can cash out before the end.</li>
            <li>The chances are one number for the game, the Momentum line: {g.home.short}’s win chance{g.league === 'epl' ? ' plus half the draw' : ''}, out of 100, from the middle of Polymarket, Kalshi and World, averaged over {x.fs.twapS} seconds. If it can’t be set, every share pays 50¢.</li>
            <li>Fee: {(SWING_FEE * 100).toFixed(0)}% × price × (1 - price), the most at 50¢.</li>
          </ul>
        </div>
      </div>
    </div>
  )
}

/** A side in words: the team it backs on the line, or Up and Down on an older window on one result. */
function sideName(g: Game, h: Pick<Hold, 'result'>, s: 'up' | 'down'): string {
  return h.result === 'share' ? g[SIDE_TEAM[s]].short : s === 'up' ? 'Up' : 'Down'
}

/** Shares already held in this window, and selling them back before the end. Always there, so buying doesn't grow the card. */
function CashOut({ w, q, held }: { w: Window; q: Quote; held: Hold | null }) {
  const x = useExchange()
  const { game: g } = useGame()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sides = held ? (['up', 'down'] as const).filter((s) => held[s] > 0) : []
  const worth = !held ? 0 : sides.reduce((sum, s) => sum + held[s] * (s === 'up' ? q.up.bid : q.down.bid) - swingFee(held[s], s === 'up' ? q.up.bid : q.down.bid), 0)
  const sell = async () => {
    if (!held) return
    setBusy(true); setError(null)
    for (const s of sides) {
      const r = await x.act(`Swing sell ${s} ${held[s]} ${w.key}`, 0, { kind: 'swingSell', w, q, side: s, shares: held[s] })
      if (!r.ok) { setError(r.message); break }
    }
    setBusy(false)
  }
  return (
    <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-4">
      <div className="min-w-0">
        <p className={clsx('truncate text-[14px] font-medium tabular-nums', !held && 'text-muted')}>
          {held ? `You hold ${sides.map((s) => `${held[s].toLocaleString()} ${sideName(g, held, s)}`).join(' and ')}` : 'No shares in this window'}
        </p>
        <p role={error ? 'alert' : undefined} className={clsx('truncate text-[13px] tabular-nums', error ? 'text-down' : 'text-muted')}>
          {error ?? (held ? `Paid ${money(held.cost)}${q.paused ? '' : ` · sells now for ${money(worth)}`}` : 'Cash out any time before the end.')}
        </p>
      </div>
      <button type="button" disabled={!held || busy || q.paused} onClick={() => void sell()} className={clsx(textAction, !held && 'invisible')}>{busy ? 'Selling' : 'Cash out'}</button>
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
      {/* At least three rows, blank ones held open, so the first buy doesn't grow the card. */}
      <div className="relative mt-2">
        <ul className="divide-y divide-line">
          {shown.map((h) => <HoldRow key={h.key} h={h} />)}
          {Array.from({ length: Math.max(0, HOLDS_SHOWN - shown.length) }, (_, i) => (
            <li key={`blank${i}`} aria-hidden className="invisible py-2.5 text-[14px]"><p>-</p><p className="text-[12px]">-</p></li>
          ))}
        </ul>
        {!list.length && <p className="absolute inset-0 grid place-items-center text-[15px] text-muted">Back a team and your window shows here.</p>}
      </div>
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
