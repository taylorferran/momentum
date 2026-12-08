'use client'

// Perps on win chance, in two layouts.
//
// Basic (the default): Up or Down, an amount and a leverage, and when to go in
// (now, or when a team scores). The ticket says in dollars what each cent is
// worth, where the position is closed out, and what each team scoring next does
// to it. Your trades and the venues sit under the chart.
//
// Pro: laid out the way Phoenix lays out a market: the market bar, the chart,
// the book and the order form side by side, positions under them. Momentum's
// own pieces sit in the same places: event triggers in the order form, the
// scenario ticket under it, the goal guard on the market bar, the venues behind
// the index.

import clsx from 'clsx'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { cents } from '@/lib/model/format'
import type { FeedEvent } from '@/lib/model/types'
import type { Point } from '@/lib/model/series'
import { scenarios, type Prices } from '@/lib/model/scenario'
import {
  health, isoHealth, liquidationPrice, markOf, maxLeverage, money, triggerText, FUNDING_8H, MAKER, TAKER, TIER_LABEL, type Position, type TriggerOn,
} from '@/lib/sim/exchange'
import { walk, sizeFor, type Book } from '@/lib/sim/book'
import type { Feed, Result } from '@/lib/sim/feed'
import { LineChart, type Level, type Pin } from '../screens/charts'
import { useGame } from '../screens/data'
import { useExchange } from '../trade/exchange'
import { AccountCard, Choice, clock, FeedBadge, GameBar, ResultPicker, textAction, Toast, usePicked, VenueStrip } from '../trade/parts'

const c1 = (p: number | null | undefined) => (p === null || p === undefined ? '-' : `${(p * 100).toFixed(1)}¢`)
const n2 = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })

type Mode = 'basic' | 'pro'
const MODE_KEY = 'gameday_perps_mode'

import { armCost, armedText, cantArm, lastScorePaid, meetsPosition } from './triggers'

export function PerpsScreen({ start = 'basic' }: { start?: Mode }) {
  const feed = usePicked()
  const [mode, setModeState] = useState<Mode>(start)
  useEffect(() => {
    try { const m = localStorage.getItem(MODE_KEY); if (m === 'basic' || m === 'pro') setModeState(m) } catch { /* private mode */ }
  }, [])
  const setMode = (m: Mode) => { setModeState(m); try { localStorage.setItem(MODE_KEY, m) } catch { /* private mode */ } }
  return (
    <div>
      <GameBar />
      <Toast />
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <ResultPicker />
        <Choice label="Layout" value={mode} onChange={setMode} options={[['basic', 'Basic'], ['pro', 'Pro']]} />
      </div>
      {mode === 'basic' ? <Basic feed={feed} /> : <Pro feed={feed} />}
    </div>
  )
}

// --- Basic -------------------------------------------------------------------------

function Basic({ feed }: { feed: Feed }) {
  const [plan, setPlan] = useState<Plan>({ delta: 0, entry: 0, when: 'now', side: 'long', size: 0 })
  const x = useExchange()
  // Your trades under the chart at their own height, and the chart takes up
  // whatever else the ticket beside them needs, so both columns end level with
  // no empty card. Then the venues beside what the next score does. The
  // balance is in the top bar; a replay's practice account, which has no top
  // bar balance, comes last. On a phone it's one column in the order you'd use it.
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px] lg:grid-rows-[1fr_auto_auto]">
      <div className="min-w-0 lg:col-start-1 lg:row-start-1 [&>section]:h-full"><Chart feed={feed} big /></div>
      <div className="lg:col-start-2 lg:row-span-2 lg:row-start-1 [&>section]:h-full"><Ticket feed={feed} onPlan={setPlan} /></div>
      <div className="lg:col-start-2 lg:row-start-3 [&>section]:h-full"><ScenarioCard feed={feed} plan={plan} /></div>
      <div className="min-w-0 lg:col-start-1 lg:row-start-2"><YourTrades /></div>
      <div className="min-w-0 lg:col-start-1 lg:row-start-3"><VenueStrip feed={feed} className="h-full" /></div>
      {!x.chain && <div className="lg:col-span-2 lg:row-start-4"><AccountCard /></div>}
    </div>
  )
}

/** What the ticket would trade, for the card that says what the next score does to it. */
interface Plan { delta: number; entry: number; when: When; side: 'long' | 'short'; size: number }

/** The scenario ticket as a card beside the order: the position after it if each side scores next, or nothing does. */
function ScenarioCard({ feed, plan }: { feed: Feed; plan: Plan }) {
  const { game: g } = useGame()
  const x = useExchange()
  if (plan.when === 'now') {
    return (
      <section aria-label="If this happens next" className="puff flex flex-col rounded-[24px] p-5">
        <p className="text-[13px] text-muted">If this happens next <span className="text-dim">(estimate)</span></p>
        <Scenario feed={feed} delta={plan.delta} entry={plan.entry} card />
      </section>
    )
  }
  // A trigger: how it works, what it would have made last time, and how it meets what's held.
  const signed = plan.side === 'long' ? plan.size : -plan.size
  const last = plan.size > 0 ? lastScorePaid(x.fs, feed.result, plan.when, signed) : null
  const held = x.acct.cross.find((p) => p.result === feed.result)
  const meets = meetsPosition(held, { kind: 'open', side: plan.side, size: plan.size })
  return (
    <section aria-label="If they score" className="puff flex flex-col rounded-[24px] p-5">
      <p className="text-[13px] text-muted">If {g[plan.when].short} score</p>
      <p className="mt-3 text-[14px] leading-snug text-second">Goes in the moment the score reaches the chain, at the house’s price from before the venues moved. It stays armed for 15 minutes. If the house has nothing to fill it with at that moment, it waits for the next score.</p>
      <dl className="mt-4 space-y-1.5 text-[14px]">
        <Row k={`On the last ${g[plan.when].short} score`}>{!last ? <span className="text-muted">None yet this game</span>
          : <span className={last.paid >= 0 ? 'text-up' : 'text-down'}>{money(last.paid, true)} <span className="text-muted">({c1(last.from)} to {c1(last.to)})</span></span>}</Row>
        <Row k="With what you hold">{meets ?? <span className="text-muted">Nothing held here</span>}</Row>
      </dl>
    </section>
  )
}

/** The position after an order of `signed` contracts at `price`, as the program would hold it. */
function positionAfter(held: Position | undefined, r: Result, signed: number, price: number, now: number): Position {
  const next = (held?.size ?? 0) + signed
  const entry = !held ? price
    : Math.sign(signed) === Math.sign(held.size) ? (held.entry * Math.abs(held.size) + price * Math.abs(signed)) / Math.abs(next)
      : Math.sign(next) !== Math.sign(held.size) ? price : held.entry
  return { result: r, size: next, entry, funding: 0, tp: null, sl: null, opened: now }
}

const STAKES = [10, 25, 50, 100] as const
const LEVERAGE = [1, 2, 3, 5] as const
/** Take profit, as a gain on the amount put in: +50% on $25 closes it once it's up about $12.50. */
const TAKE = [0, 0.25, 0.5, 1] as const
type When = 'now' | 'home' | 'away'

/** The price at which a position of `size` (signed) from `entry` is up `gain` dollars, to 0.1¢; null past 1¢ or 99¢. */
function takeAt(size: number, entry: number, gain: number): number | null {
  if (!size || !(gain > 0)) return null
  const t = entry + gain / size
  return t > 0.01 && t < 0.99 ? Math.round(t * 1000) / 1000 : null
}

function Ticket({ feed, onPlan }: { feed: Feed; onPlan: (p: Plan) => void }) {
  const x = useExchange()
  const { game: g } = useGame()
  const [side, setSide] = useState<'long' | 'short'>('long')
  const [amount, setAmount] = useState('25')
  const [lev, setLev] = useState<(typeof LEVERAGE)[number]>(3)
  const [when, setWhen] = useState<When>('now')
  const [take, setTake] = useState<(typeof TAKE)[number]>(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const buy = side === 'long'
  const book = x.book(feed.result)
  const levels = buy ? book.asks : book.bids
  const ref = levels[0]?.price ?? feed.price
  const stake = Number(amount) || 0
  const size = ref ? Math.floor((stake * lev) / Math.max(ref, 0.01)) : 0
  const w = walk(levels, size)
  const fill = when === 'now' && w.filled ? w.avg : ref ?? 0
  const notional = size * fill
  const fee = notional * TAKER
  const margin = notional / maxLeverage(size)
  const held = x.acct.cross.find((p) => p.result === feed.result)
  const after = size ? positionAfter(held, feed.result, buy ? size : -size, fill, x.fs.now) : undefined
  const liq = after ? liquidationPrice({ ...x.acct, cash: x.acct.cash - fee }, x.fs, feed.result, after) : null
  const lossAtLiq = after && liq !== null ? Math.abs(after.size * (liq - after.entry)) : null
  const takeGain = stake * take
  const tp = when === 'now' && size > 0 ? takeAt(buy ? size : -size, fill, takeGain) : null
  const settled = feed.status === 'final'
  const who = (s: 'home' | 'away') => g[s].short
  // A trigger: what arming costs, and whether it can be armed now (never while halted).
  const on: TriggerOn | null = when === 'now' ? null : { kind: when === 'home' ? 'homeScores' : 'awayScores' }
  const rates = x.rates(feed.result)
  const premium = on ? armCost(rates, on, size) : null
  const refuse = on ? cantArm(feed.status, rates) : null
  const closed = when === 'now' ? book.paused || settled : refuse !== null
  useEffect(() => { onPlan({ delta: when === 'now' ? (buy ? size : -size) : 0, entry: fill, when, side, size }) }, [onPlan, when, buy, side, size, fill])

  const submit = async () => {
    setBusy(true); setError(null)
    let r: { ok: boolean; message: string }
    if (when === 'now') {
      r = await x.act(`${side} ${size} ${feed.short} market`, margin + fee, { kind: 'perp', order: {
        result: feed.result, side: buy ? 'buy' : 'sell', size, type: 'market', reduceOnly: false, postOnly: false, via: 'wallet',
        ...(tp !== null ? { tp } : {}),
      } })
    } else {
      const t = { result: feed.result, on: { kind: when === 'home' ? 'homeScores' : 'awayScores' } as TriggerOn, do: { kind: 'open' as const, side, size }, slippage: 0.05 }
      r = await x.act(triggerText(t, { home: who('home'), away: who('away') }, feed.short), margin + (premium ?? 0), { kind: 'trigger', ...t, premium: premium ?? 0 })
    }
    setBusy(false)
    if (!r.ok) setError(r.message)
  }

  return (
    <section aria-label="Trade" className="puff flex flex-col rounded-[24px] p-5">
      <p className="text-[13px] text-muted">Where is {feed.label.toLowerCase()} heading?</p>
      <div className="mt-2 grid grid-cols-2 gap-2">
        {(['long', 'short'] as const).map((s) => {
          const on = side === s
          return (
            <button key={s} type="button" onClick={() => setSide(s)} aria-pressed={on}
              className={clsx('flex h-[72px] flex-col items-start justify-center rounded-[16px] px-4 text-left transition-colors',
                on ? (s === 'long' ? 'pill-yes' : 'pill-no') : s === 'long' ? 'bg-up/[0.08] text-up hover:bg-up/[0.12]' : 'bg-down/[0.08] text-down hover:bg-down/[0.12]')}>
              <span className="text-[18px] font-semibold">{s === 'long' ? '▲ Up' : '▼ Down'}</span>
              <span className={clsx('text-[13px]', on ? 'opacity-80' : 'opacity-70')}>{s === 'long' ? 'Long: gain as it rises' : 'Short: gain as it falls'}</span>
            </button>
          )
        })}
      </div>

      <label htmlFor="perp-amount" className="mt-5 block text-[13px] text-muted">Amount</label>
      <div className="mt-1 flex items-baseline border-b border-line pb-1 transition-colors focus-within:border-second">
        <span className="text-[30px] font-medium text-dim">$</span>
        <input id="perp-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
          className="h-12 min-w-0 flex-1 bg-transparent px-1 text-[30px] font-medium tabular-nums outline-none" />
      </div>
      <Choice className="mt-3" label="Amount" size="sm" value={STAKES.find((n) => n === stake) ?? null} onChange={(n) => setAmount(String(n))}
        options={STAKES.map((n) => [n, `$${n}`] as const)} />

      <div className="mt-5 flex items-end justify-between gap-4">
        <p className="pb-1.5 text-[13px] text-muted">Leverage</p>
        <Choice label="Leverage" value={lev} onChange={setLev} options={LEVERAGE.map((n) => [n, `${n}x`] as const)} />
      </div>
      <div className="mt-3 flex items-end justify-between gap-4">
        <p className="pb-1.5 text-[13px] text-muted">Go in</p>
        <Choice label="When to go in" size="sm" value={when} onChange={setWhen}
          options={[['now', 'Now'], ['home', `If ${who('home')} score`], ['away', `If ${who('away')} score`]]} />
      </div>
      <div className="mt-3 flex items-end justify-between gap-4">
        <p className="pb-1.5 text-[13px] text-muted">Take profit</p>
        {/* A trigger's price isn't known until the goal, so its take profit is set once it's in. */}
        <div className="relative">
          <Choice label="Take profit" size="sm" value={take} onChange={setTake} className={clsx(when !== 'now' && 'invisible')}
            options={TAKE.map((n) => [n, n ? `+${n * 100}%` : 'Off'] as const)} />
          {when !== 'now' && <p className="absolute bottom-1.5 right-0 whitespace-nowrap text-[14px] text-dim">Once it’s in</p>}
        </div>
      </div>

      {/* Always the same rows and the same box, '-' until there's an amount and a price, so the ticket never changes height. */}
      <dl className="mt-5 space-y-1.5 text-[14px]">
        <Row k="You’re trading">{size > 0 && ref !== null ? <>{money(notional)} <span className="text-muted">· {n2(size)} at {c1(fill)}{when !== 'now' ? ' now' : ''}</span></> : '-'}</Row>
        <Row k="Each 1¢ it moves">{size > 0 ? money(size * 0.01) : '-'}</Row>
        <Row k="Takes profit at">{!(size > 0) ? '-'
          : when !== 'now' ? <span className="text-muted">Set it under Your trades</span>
            : !take ? <span className="text-muted">Off: you close it</span>
              : tp === null ? <span className="text-muted">Past {buy ? '99¢' : '1¢'}: pick less</span>
                : <span className="text-up">{c1(tp)}, about +{money(takeGain)}</span>}</Row>
        <Row k="Closed out at">{!(size > 0) ? '-' : liq === null ? <span className="text-muted">Never, even at {buy ? '0¢' : '100¢'}</span> : <span className="text-down">{c1(liq)}, losing about {money(lossAtLiq ?? 0)}</span>}</Row>
        <Row k={when === 'now' ? 'Fee' : 'Fee, and to arm it'}>{!(size > 0) ? '-' : when === 'now' ? money(fee) : premium === null ? <span className="text-muted">{money(fee)} · not offered here</span> : <>{money(fee)} <span className="text-muted">· {money(premium)} for 15 min</span></>}</Row>
      </dl>
      <button type="button" disabled={busy || size <= 0 || closed || settled} onClick={() => void submit()}
        className={clsx('mt-4 h-14 w-full rounded-[14px] text-[17px] font-semibold disabled:opacity-50', when !== 'now' ? 'pill-accent' : buy ? 'pill-yes' : 'pill-no')}>
        {busy ? (x.session ? 'Signing' : 'Check your wallet')
          : !x.wallet ? 'Connect wallet'
            : when === 'now' ? `Go ${buy ? 'Up' : 'Down'} · ${money(stake)} at ${lev}x`
              : `Go ${buy ? 'Up' : 'Down'} if ${who(when)} score`}
      </button>
      {/* One slot, two lines tall: the error, why it's not trading, or how signing works. */}
      <p role={error ? 'alert' : 'status'} className={clsx('mt-2 min-h-[2lh] text-center text-[12px] leading-snug', error ? 'text-down' : closed ? 'text-warn' : 'text-dim')}>
        {error ?? (refuse ?? (closed ? (settled ? 'This market has settled.' : feed.reason ?? 'Trading is paused.') : x.session ? 'One-tap is on: no popup.' : 'Your wallet asks to approve each order. One-tap skips that.'))}
      </p>

      <div className="mt-auto" />
      <details className="group mt-4 border-t border-line pt-3">
        <summary className="cursor-pointer list-none text-[13px] font-medium text-second marker:hidden hover:text-ink">
          How Perps work <span className="text-dim group-open:hidden">+</span>
        </summary>
        <ul className="mt-2 space-y-1.5 text-[13px] leading-snug text-muted">
          <li>You trade {feed.label.toLowerCase()} as a price from 0 to 100¢: the middle of Polymarket, Kalshi and World.</li>
          <li>Up gains as it rises, Down gains as it falls. Leverage multiplies both the gain and the loss, up to 5x.</li>
          <li>Close whenever you like. Whatever is still open at full time settles at 100¢ if it happened and 0 if not.</li>
          <li>If the price runs too far against you, the position is closed out. Nobody is closed out in the seconds after a score: trading waits until the venues agree.</li>
          <li>“If they score” is an option the house sells you: it costs a little per minute armed, paid up front for 15 minutes, because it fills at the price before the goal.</li>
        </ul>
      </details>
    </section>
  )
}

/** The account's positions, armed plays and locks, in words, with Close and Cancel. */
function YourTrades() {
  const x = useExchange()
  const { game: g } = useGame()
  const names = { home: g.home.short, away: g.away.short }
  const empty = !x.acct.cross.length && !x.acct.isolated.length && !x.acct.triggers.length
  return (
    <section aria-label="Your trades" className="puff rounded-[24px] p-5">
      <h2 className="text-[13px] text-muted">Your trades</h2>
      {empty ? <p className="mt-2 text-[14px] text-muted">Nothing open yet. Pick Up or Down and an amount to start.</p> : (
        <ul className="mt-1 divide-y divide-line">
          {x.acct.cross.map((p) => <PositionRow key={p.result} p={p} />)}
          {x.acct.isolated.map((i) => {
            const ih = isoHealth(i, x.fs)
            return (
              <li key={i.id} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-[15px] font-medium">{label(x, i.result)} · <span className={i.size > 0 ? 'text-up' : 'text-down'}>{i.size > 0 ? 'Up' : 'Down'}</span> <span className="text-[13px] font-normal text-accent">{i.label}</span></p>
                  <p className="text-[13px] text-muted tabular-nums">{n2(Math.abs(i.size))} from {c1(i.entry)}{i.covered ? ' · can’t be closed out' : ''}</p>
                </div>
                <div className="shrink-0 text-right">
                  <p className={clsx('text-[17px] font-medium tabular-nums', ih.upnl >= 0 ? 'text-up' : 'text-down')}>{money(ih.upnl, true)}</p>
                  <button type="button" onClick={() => void x.act(`close ${i.id}`, 0, { kind: 'closeIso', id: i.id })} className={textAction}>Close</button>
                </div>
              </li>
            )
          })}
          {x.acct.triggers.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="text-[15px]">{triggerText(t, names, label(x, t.result))}</p>
                <p className={clsx('text-[13px]', t.waiting ? 'text-warn' : 'text-muted')}>{t.waiting ? 'Firing' : armedText(t, x.fs.now)}{meetsPosition(x.acct.cross.find((p) => p.result === t.result), t.do) ? ` · ${meetsPosition(x.acct.cross.find((p) => p.result === t.result), t.do)}` : ''}</p>
              </div>
              <button type="button" onClick={() => void x.act(`cancel ${t.id}`, 0, { kind: 'cancelTrigger', id: t.id })} className={textAction}>Cancel</button>
            </li>
          ))}
        </ul>
      )}
      <TriggerNews />
    </section>
  )
}

/** The last few things that happened to triggers (filled, missed, lapsed), from the account's notes. */
function TriggerNews() {
  const x = useExchange()
  const news = x.acct.notes.filter((n) => /^Trigger/.test(n.text)).slice(0, 3)
  if (!news.length) return null
  return (
    <ul className="mt-3 space-y-1 border-t border-line pt-3 text-[13px]">
      {news.map((n) => <li key={n.id} className={n.tone === 'up' ? 'text-up' : n.tone === 'down' ? 'text-down' : 'text-muted'}>{n.text}</li>)}
    </ul>
  )
}

/** The team whose score hurts this position, if one does: the other side for a long, this side for a short. None for the draw. */
function hurtBy(r: Result, long: boolean): 'home' | 'away' | null {
  if (r === 'draw' || r === 'share') return null
  return long ? (r === 'home' ? 'away' : 'home') : r
}

function PositionRow({ p }: { p: Position }) {
  const x = useExchange()
  const { game: g } = useGame()
  const [busy, setBusy] = useState(false)
  const m = markOf(x.fs, p.result) ?? p.entry
  const pnl = p.size * (m - p.entry)
  const liq = liquidationPrice(x.acct, x.fs, p.result)
  const hurt = hurtBy(p.result, p.size > 0)
  const guarded = x.acct.triggers.some((t) => t.result === p.result && t.do.kind === 'close')
  const feed = x.fs.feeds.find((f) => f.result === p.result)
  const rates = x.rates(p.result)
  const guardOn: TriggerOn | null = hurt ? { kind: hurt === 'home' ? 'homeScores' : 'awayScores' } : null
  const guardCost = guardOn ? armCost(rates, guardOn, Math.abs(p.size)) : null
  const guardRefused = cantArm(feed?.status, rates)
  const [picking, setPicking] = useState(false)
  const run = async (f: () => Promise<unknown>) => { setBusy(true); await f(); setBusy(false) }
  const setTake = (tp: number | null) => run(() => x.act(`tp ${p.result}`, 0, { kind: 'tpsl', result: p.result, tp, sl: p.sl })).then(() => setPicking(false))
  // Targets a 5, 10 and 20¢ move away, in dollars, where the price can still get to.
  const targets = [0.05, 0.1, 0.2].map((move) => ({ gain: Math.abs(p.size) * move, at: takeAt(p.size, p.entry, Math.abs(p.size) * move) }))
    .filter((t): t is { gain: number; at: number } => t.at !== null)
  return (
    <li className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <p className="truncate text-[15px] font-medium">{label(x, p.result)} · <span className={p.size > 0 ? 'text-up' : 'text-down'}>{p.size > 0 ? 'Up' : 'Down'}</span></p>
        <p className="text-[13px] text-muted tabular-nums">{n2(Math.abs(p.size))} from {c1(p.entry)} · now {c1(m)}{liq !== null ? ` · closed out at ${c1(liq)}` : ''}</p>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px]">
          {p.tp !== null ? (
            <span className="text-muted">Takes profit at {c1(p.tp)}, about +{money(Math.abs(p.size * (p.tp - p.entry)))}{' '}
              <button type="button" disabled={busy} onClick={() => void setTake(null)} className={textAction}>Remove</button></span>
          ) : picking ? (
            <span className="flex flex-wrap items-baseline gap-x-3">
              <span className="text-muted">Take profit at</span>
              {targets.map((t) => (
                <button key={t.at} type="button" disabled={busy} onClick={() => void setTake(t.at)} className={textAction}>+{money(t.gain)}</button>
              ))}
              {!targets.length && <span className="text-dim">no room left</span>}
              <button type="button" onClick={() => setPicking(false)} className="text-dim hover:text-second">Cancel</button>
            </span>
          ) : (
            <button type="button" disabled={busy} onClick={() => setPicking(true)} className={textAction}>Take profit</button>
          )}
          {hurt && !picking && (guarded ? <span className="text-muted">Closes if {g[hurt].short} score</span> : guardRefused ? (
            <span className="text-dim" title={guardRefused}>Close it if {g[hurt].short} score: {feed?.status === 'halted' ? 'not while halted' : 'not offered'}</span>
          ) : (
            <button type="button" disabled={busy} className={textAction}
              onClick={() => void run(() => x.act(`guard ${p.result}`, guardCost ?? 0, { kind: 'trigger', result: p.result, on: guardOn!, do: { kind: 'close' }, slippage: 0.05, premium: guardCost ?? 0 }))}>
              Close it if {g[hurt].short} score{guardCost !== null ? ` · ${money(guardCost)}` : ''}
            </button>
          ))}
        </div>
      </div>
      <div className="shrink-0 text-right">
        <p className={clsx('text-[17px] font-medium tabular-nums', pnl >= 0 ? 'text-up' : 'text-down')}>{money(pnl, true)}</p>
        <button type="button" disabled={busy} onClick={() => void run(() => x.act(`close 1 ${p.result}`, 0, { kind: 'close', result: p.result, share: 1 }))} className={textAction}>Close</button>
      </div>
    </li>
  )
}

const label = (x: ReturnType<typeof useExchange>, r: Result) => x.fs.feeds.find((f) => f.result === r)?.label ?? r

// --- Pro ---------------------------------------------------------------------------

function Pro({ feed }: { feed: Feed }) {
  const [price, setPrice] = useState<number | null>(null)
  const x = useExchange()
  // Phoenix's layout: the chart with your positions under it, beside the book
  // and the order form, which run the full height of both. The positions keep
  // their own height and the chart takes up the rest, so the three columns end
  // level. Then the venues beside account health. The balance is in the top
  // bar; a replay's practice account comes last.
  return (
    <div>
      <MarketBar feed={feed} />
      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_260px_340px] lg:grid-rows-[1fr_auto_auto]">
        <div className="min-w-0 lg:col-start-1 lg:row-start-1 [&>section]:h-full"><Chart feed={feed} /></div>
        <div className="lg:col-start-2 lg:row-span-2 lg:row-start-1 [&>section]:h-full"><OrderBook feed={feed} onPick={setPrice} /></div>
        <div className="lg:col-start-3 lg:row-span-2 lg:row-start-1 [&>section]:h-full"><OrderForm feed={feed} price={price} setPrice={setPrice} /></div>
        <div className="min-w-0 lg:col-start-1 lg:row-start-2"><Bottom /></div>
        <div className="min-w-0 lg:col-span-2 lg:col-start-1 lg:row-start-3"><VenueStrip feed={feed} className="h-full" /></div>
        <div className="lg:col-start-3 lg:row-start-3 [&>section]:h-full"><Health /></div>
        {!x.chain && <div className="lg:col-span-3 lg:row-start-4"><AccountCard /></div>}
      </div>
    </div>
  )
}

function Stat({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('shrink-0', className)}>
      <p className="text-[12px] text-muted">{label}</p>
      <div className="text-[15px] font-medium tabular-nums">{children}</div>
    </div>
  )
}

function MarketBar({ feed }: { feed: Feed }) {
  const x = useExchange()
  const first = feed.line[0]?.[1] ?? null
  const change = feed.price !== null && first !== null ? feed.price - first : null
  const toHour = 3600 - (x.fs.now % 3600)
  const oi = x.acct.cross.filter((p) => p.result === feed.result).reduce((s, p) => s + Math.abs(p.size), 0)
  return (
    <section aria-label="Market" className="puff flex flex-wrap items-center gap-x-6 gap-y-3 rounded-[24px] px-5 py-4">
      <div className="flex items-baseline gap-2">
        <span className="text-[28px] font-medium tracking-tight tabular-nums">{c1(markOf(x.fs, feed.result))}</span>
        {change !== null && <span className={clsx('text-[14px] font-medium tabular-nums', change >= 0 ? 'text-up' : 'text-down')}>{change >= 0 ? '+' : ''}{(change * 100).toFixed(1)}¢</span>}
      </div>
      <div className="scrollbar-hide flex gap-6 overflow-x-auto">
        <Stat label="Index">{c1(feed.price)}</Stat>
        <Stat label="Mark">{c1(markOf(x.fs, feed.result))}</Stat>
        <Stat label="Funding / next">
          <span className="text-up">{(FUNDING_8H * 100 / 8).toFixed(5)}%</span> <span className="text-muted">{clock(toHour)}</span>
        </Stat>
        <Stat label="Max leverage">5x</Stat>
        <Stat label="Your size">{oi ? n2(oi) : '-'}</Stat>
        <Stat label="Feed"><FeedBadge feed={feed} /></Stat>
      </div>
    </section>
  )
}

/** The picked result's index over time, with your levels on it. `big` leads with the price and its move, for Basic. */
function Chart({ feed, big = false }: { feed: Feed; big?: boolean }) {
  const x = useExchange()
  const d = useGame()
  const held = x.acct.cross.find((p) => p.result === feed.result)
  const liq = liquidationPrice(x.acct, x.fs, feed.result)
  const t0 = feed.line[0]?.[0] ?? 0
  const pins = useMemo((): Pin[] => {
    const byId = new Map(d.events.map((e) => [e.id, e]))
    return x.fs.plays.filter((p) => p.t >= t0 && p.kind !== 'period').slice(-6).map((p) => {
      const ev: FeedEvent = [...byId.values()].find((e) => e.kind === 'score' && Math.abs(Date.parse(e.at) / 1000 - p.t) < 1)
        ?? { id: `play${p.seq}`, gameId: d.game.id, at: new Date(p.t * 1000).toISOString(), kind: 'score', source: 'espn', title: p.label }
      return { t: p.t, event: ev, up: p.kind === feed.result }
    })
  }, [x.fs.plays, d.events, d.game.id, feed.result, t0])
  const levels: Level[] = []
  if (held) levels.push({ v: held.entry, label: 'Entry', color: 'var(--color-second)' })
  if (liq !== null) levels.push({ v: liq, label: 'Liq.', color: 'var(--color-down)' })
  if (held?.tp) levels.push({ v: held.tp, label: 'TP', color: 'var(--color-up)' })
  if (held?.sl) levels.push({ v: held.sl, label: 'SL', color: 'var(--color-down)' })
  // The line ends at the index the page shows, so the tag on the axis and the figures above agree.
  const pts = useMemo(() => {
    const l = feed.line, last = l.at(-1)
    if (feed.price === null || !last) return l
    return last[0] >= x.fs.now ? [...l.slice(0, -1), [last[0], feed.price] as Point] : [...l, [x.fs.now, feed.price] as Point]
  }, [feed.line, feed.price, x.fs.now])
  const first = pts[0]
  const mins = first ? Math.round(((pts.at(-1)?.[0] ?? first[0]) - first[0]) / 60) : 0
  const span = x.replay ? 'this replay' : mins >= 55 ? 'the last hour' : `the last ${Math.max(1, mins)} min`
  const change = feed.price !== null && first ? Math.round((feed.price - first[1]) * 1000) / 1000 : null
  return (
    <section aria-label="Chart" className="puff flex min-w-0 flex-col rounded-[24px] p-5">
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-3 text-[15px] font-medium">{feed.label} <FeedBadge feed={feed} /></p>
        {!big && <p className="text-[13px] text-muted">Index, {span}</p>}
      </div>
      {big && (
        <p className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-[40px] font-semibold leading-none tracking-[-0.03em] tabular-nums">{c1(feed.price)}</span>
          <span className={clsx('text-[14px] tabular-nums', change === null || change === 0 ? 'text-muted' : change > 0 ? 'text-up' : 'text-down')}>
            {change === null ? '' : change === 0 ? `No change over ${span}` : `${change > 0 ? 'Up' : 'Down'} ${(Math.abs(change) * 100).toFixed(1)}¢ over ${span}`}
          </span>
        </p>
      )}
      <LineChart pts={pts} fmt={(v) => c1(v)} tick={(v, step) => `${(v * 100).toFixed(step < 0.01 ? 1 : 0)}¢`} pins={pins} levels={levels}
        className={clsx('mt-4 flex-1', big ? 'min-h-[300px]' : 'min-h-[340px]')} label={`${feed.label} index over time`} />
    </section>
  )
}

function OrderBook({ feed, onPick }: { feed: Feed; onPick: (p: number) => void }) {
  const x = useExchange()
  const book = x.book(feed.result)
  const max = Math.max(book.asks.at(-1)?.total ?? 1, book.bids.at(-1)?.total ?? 1)
  // Always twelve rows a side, blank where the book is thinner, so the card doesn't change height as quotes come and go.
  const DEPTH = 12
  const asks = book.paused ? [] : book.asks.slice(0, DEPTH).reverse()
  const bids = book.paused ? [] : book.bids.slice(0, DEPTH)
  const blank = (n: number, k: string) => Array.from({ length: Math.max(0, DEPTH - n) }, (_, i) => <div key={`${k}${i}`} aria-hidden className="px-5 py-[3px] text-[13px]">&nbsp;</div>)
  const mine = new Set(x.acct.orders.filter((o) => o.result === feed.result).map((o) => o.price.toFixed(3)))
  const row = (l: Book['asks'][number], side: 'ask' | 'bid') => (
    <button key={`${side}${l.price}`} onClick={() => onPick(l.price)} title="Use this price"
      className="relative grid w-full grid-cols-3 px-5 py-[3px] text-[13px] tabular-nums hover:bg-tint/[0.04]">
      <span className={clsx('absolute inset-y-0 right-0', side === 'ask' ? 'bg-down/[0.08]' : 'bg-up/[0.08]')} style={{ width: `${(l.total / max) * 100}%` }} aria-hidden />
      <span className={clsx('relative text-left', side === 'ask' ? 'text-down' : 'text-up')}>{mine.has(l.price.toFixed(3)) && '● '}{(l.price * 100).toFixed(1)}</span>
      <span className="relative text-right">{n2(l.size)}</span>
      <span className="relative text-right text-muted">{n2(l.total)}</span>
    </button>
  )
  return (
    <section aria-label="Order book" className="puff flex flex-col overflow-hidden rounded-[24px] py-5">
      <div className="flex items-center justify-between px-5 pb-3">
        <p className="text-[15px] font-medium">Order book</p>
        <span className="text-[11px] text-muted" title="The house vault takes the other side of every trade, up to its cap. It leans its prices against what it already holds.">
          {book.paused ? 'house vault' : `house vault ${Math.round(Math.abs(book.u) * 100)}% ${book.u > 0.005 ? 'long' : book.u < -0.005 ? 'short' : 'flat'}`}
        </span>
      </div>
      <div className="grid grid-cols-3 px-5 pb-1 text-[11px] text-muted"><span>Price ¢</span><span className="text-right">Size</span><span className="text-right">Total</span></div>
      {/* The asks sit on the spread and the bids hang from it, so the middle stays in the middle however tall the card is. */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-1 flex-col justify-end">
          {blank(asks.length, 'a')}
          {asks.map((l) => row(l, 'ask'))}
        </div>
        <div className="my-1 flex items-center justify-between border-y border-line bg-tint/[0.03] px-5 py-1.5 text-[13px] tabular-nums">
          <span className="font-semibold">{c1(feed.price)}</span>
          <span className="text-muted">{book.paused ? (feed.status === 'final' ? 'Settled' : 'Quotes pulled while halted') : `spread ${((book.spread) * 100).toFixed(1)}¢`}</span>
        </div>
        <div className="flex-1">
          {bids.map((l) => row(l, 'bid'))}
          {blank(bids.length, 'b')}
        </div>
      </div>
    </section>
  )
}

type Kind = 'market' | 'limit' | 'event'
const ON_LABEL: Record<TriggerOn['kind'], string> = {
  homeScores: 'Home scores', awayScores: 'Away scores', nextScoreBy: 'Next score by', periodEnds: 'Period ends', scoreIs: 'Score becomes',
}

function OrderForm({ feed, price, setPrice }: { feed: Feed; price: number | null; setPrice: (p: number | null) => void }) {
  const x = useExchange()
  const { game: g } = useGame()
  const [side, setSide] = useState<'long' | 'short'>('long')
  const [kind, setKind] = useState<Kind>('market')
  const [sizeText, setSizeText] = useState('')
  const [pctUsed, setPct] = useState(0)
  const [reduceOnly, setReduceOnly] = useState(false)
  const [postOnly, setPostOnly] = useState(false)
  const [tpsl, setTpslOpen] = useState(false)
  const [tp, setTp] = useState('')
  const [sl, setSl] = useState('')
  const [on, setOn] = useState<TriggerOn['kind']>('homeScores')
  const [nextBy, setNextBy] = useState<'home' | 'away'>('home')
  const [scoreH, setScoreH] = useState(String((g.score?.home ?? 0) + 1))
  const [scoreA, setScoreA] = useState(String(g.score?.away ?? 0))
  const [act, setAct] = useState<'open' | 'close'>('open')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const book = x.book(feed.result)
  const h = health(x.acct, x.fs)
  const buy = side === 'long'
  const levels = buy ? book.asks : book.bids
  const index = feed.price ?? 0.5
  const limitPrice = price ?? (buy ? book.bids[0]?.price : book.asks[0]?.price) ?? index
  const unit = kind === 'limit' ? limitPrice : (levels[0]?.price ?? index)
  const maxSize = sizeFor(levels, h.free * maxLeverage(0), (p) => p) || (h.free * 5) / Math.max(unit, 0.01)
  const size = Number(sizeText) || 0
  const w = walk(levels, size)
  const fillPrice = kind === 'limit' ? limitPrice : w.filled ? w.avg : unit
  const notional = size * fillPrice
  const fee = notional * (kind === 'limit' && postOnly ? MAKER : TAKER)
  const margin = notional / maxLeverage(size)
  const held = x.acct.cross.find((p) => p.result === feed.result)
  const after: Position | undefined = size ? positionAfter(held, feed.result, buy ? size : -size, fillPrice, x.fs.now) : undefined
  const liq = after ? liquidationPrice({ ...x.acct, cash: x.acct.cash - fee }, x.fs, feed.result, after) : null
  const slip = kind === 'market' && w.filled ? Math.abs(w.avg - (levels[0]?.price ?? w.avg)) : 0

  const setFromPct = (p: number) => { setPct(p); setSizeText(p ? String(Math.floor(maxSize * (p / 100))) : '') }
  // A trigger: what arming costs (a close arms what is held), and whether it can be armed now.
  const trigOn: TriggerOn = on === 'nextScoreBy' ? { kind: on, side: nextBy } : on === 'scoreIs' ? { kind: on, home: Number(scoreH) || 0, away: Number(scoreA) || 0 } : { kind: on } as TriggerOn
  const rates = x.rates(feed.result)
  const premium = kind === 'event' ? armCost(rates, trigOn, act === 'close' ? Math.abs(held?.size ?? 0) : size) : null
  const refuse = kind === 'event' ? cantArm(feed.status, rates) : null
  const meets = kind === 'event' ? meetsPosition(held, act === 'close' ? { kind: 'close' } : { kind: 'open', side, size }) : null

  const submit = async () => {
    setBusy(true); setError(null)
    const names = { home: g.home.short, away: g.away.short }
    let r: { ok: boolean; message: string }
    if (kind === 'event') {
      const t = { result: feed.result, on: trigOn, do: act === 'close' ? { kind: 'close' as const } : { kind: 'open' as const, side, size }, slippage: 0.05 }
      r = await x.act(triggerText(t, names, feed.short), (act === 'close' ? 0 : margin) + (premium ?? 0), { kind: 'trigger', ...t, premium: premium ?? 0 })
    } else {
      const tpN = tp ? Number(tp) / 100 : null, slN = sl ? Number(sl) / 100 : null
      r = await x.act(`${side} ${size} ${feed.short} ${kind}${kind === 'limit' ? ` @ ${limitPrice}` : ''}`, reduceOnly ? 0 : margin + fee, { kind: 'perp', order: {
        result: feed.result, side: buy ? 'buy' : 'sell', size, type: kind, price: kind === 'limit' ? limitPrice : undefined,
        reduceOnly, postOnly, tp: tpsl ? tpN : undefined, sl: tpsl ? slN : undefined, via: 'wallet',
      } })
    }
    setBusy(false)
    if (!r.ok) setError(r.message)
    else { setSizeText(''); setPct(0) }
  }

  const ready = kind === 'event' ? !refuse && (act === 'close' ? !!held : size > 0) : size > 0
  return (
    <section aria-label="Order" className="puff flex flex-col rounded-[24px] p-5">
      <div className="grid grid-cols-2 gap-1.5 rounded-[14px] bg-tint/[0.05] p-1">
        {(['long', 'short'] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} aria-pressed={side === s}
            className={clsx('h-10 rounded-[11px] text-[15px] font-semibold capitalize', side === s ? (s === 'long' ? 'pill-yes' : 'pill-no') : 'text-muted')}>{s}</button>
        ))}
      </div>
      <div role="tablist" aria-label="Order type" className="mt-3 flex gap-4 px-1">
        {([['market', 'Market'], ['limit', 'Limit'], ['event', 'On a play']] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={kind === k} onClick={() => setKind(k)} className={clsx('h-8 text-[15px] font-medium', kind === k ? 'text-ink' : 'text-dim')}>
            {label}{k === 'event' && <span className="ml-1 align-top text-[10px] font-semibold text-accent">NEW</span>}
          </button>
        ))}
      </div>

      {kind === 'event' && (
        <div className="mt-3 space-y-2 rounded-[14px] bg-accent/[0.05] p-3">
          <label className="block text-[12px] text-muted" htmlFor="on">When</label>
          <select id="on" value={on} onChange={(e) => setOn(e.target.value as TriggerOn['kind'])} className="well h-10 w-full rounded-[10px] px-3 text-[14px]">
            {Object.entries(ON_LABEL).map(([k, v]) => <option key={k} value={k}>{k === 'homeScores' ? `${g.home.short} score` : k === 'awayScores' ? `${g.away.short} score` : v}</option>)}
          </select>
          {on === 'nextScoreBy' && (
            <Choice label="Next score by" size="sm" value={nextBy} onChange={setNextBy} options={[['home', g.home.short], ['away', g.away.short]]} />
          )}
          {on === 'scoreIs' && (
            <div className="flex items-center gap-2 text-[14px]">
              <span>{g.home.code.toUpperCase()}</span>
              <input aria-label="Home score" value={scoreH} onChange={(e) => setScoreH(e.target.value.replace(/\D/g, ''))} className="well h-9 w-14 rounded-[10px] text-center tabular-nums" />
              <span>-</span>
              <input aria-label="Away score" value={scoreA} onChange={(e) => setScoreA(e.target.value.replace(/\D/g, ''))} className="well h-9 w-14 rounded-[10px] text-center tabular-nums" />
              <span>{g.away.code.toUpperCase()}</span>
            </div>
          )}
          <p className="text-[12px] text-muted">Then</p>
          <Choice label="Then" size="sm" value={act} onChange={setAct}
            options={[['open', <span key="o" className="capitalize">{side} {feed.short}</span>], ['close', `Close my ${feed.short}`]]} />
          <p className="text-[12px] leading-snug text-muted">Fills the moment the play lands, sent with the goal itself, against the house’s quotes from before the venues repriced (within 5¢). Armed for 15 minutes for a premium paid up front; if nothing fills at the play it waits for the next one. Only plays after you place it count.</p>
        </div>
      )}

      {kind === 'limit' && (
        <>
          <label htmlFor="limit" className="mt-3 block text-[12px] text-muted">Price (¢)</label>
          <div className="well mt-1 flex items-center rounded-[12px] px-3">
            <input id="limit" inputMode="decimal" value={(limitPrice * 100).toFixed(1)} onChange={(e) => { const v = Number(e.target.value); if (v > 0 && v < 100) setPrice(v / 100) }}
              className="h-11 min-w-0 flex-1 bg-transparent text-[17px] font-medium tabular-nums outline-none" />
            <button onClick={() => setPrice(feed.price)} className="text-[12px] font-medium text-accent">Mid</button>
          </div>
        </>
      )}

      {!(kind === 'event' && act === 'close') && (
        <>
          <label htmlFor="size" className="mt-3 block text-[12px] text-muted">Size (contracts, $1 each at 100%)</label>
          <div className="well mt-1 flex items-center rounded-[12px] px-3">
            <input id="size" inputMode="decimal" value={sizeText} placeholder="0" onChange={(e) => { setSizeText(e.target.value.replace(/[^0-9.]/g, '')); setPct(0) }}
              className="h-11 min-w-0 flex-1 bg-transparent text-[17px] font-medium tabular-nums outline-none placeholder:text-dim" />
            <span className="text-[13px] text-muted tabular-nums">{money(notional)}</span>
          </div>
          <div className="mt-3">
            <input type="range" min={0} max={100} step={5} value={pctUsed} onChange={(e) => setFromPct(Number(e.target.value))} aria-label="Share of buying power" className="w-full accent-accent" />
            <div className="flex justify-between text-[11px] text-muted tabular-nums"><span>0%</span><span>{pctUsed}% of buying power</span><span>5x</span></div>
          </div>
        </>
      )}

      {kind !== 'event' && (
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-[13px]">
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} className="accent-accent" /> Reduce only</label>
          {kind === 'limit' && <label className="flex items-center gap-1.5"><input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} className="accent-accent" /> Post only</label>}
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={tpsl} onChange={(e) => setTpslOpen(e.target.checked)} className="accent-accent" /> TP / SL</label>
        </div>
      )}
      {tpsl && kind !== 'event' && (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <input aria-label="Take profit, cents" placeholder="TP ¢" inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value.replace(/[^0-9.]/g, ''))} className="well h-10 rounded-[10px] px-3 text-[14px] tabular-nums" />
          <input aria-label="Stop loss, cents" placeholder="SL ¢" inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value.replace(/[^0-9.]/g, ''))} className="well h-10 rounded-[10px] px-3 text-[14px] tabular-nums" />
        </div>
      )}

      <dl className="mt-4 space-y-1 text-[13px]">
        {kind === 'market' && <Row k="Est. fill">{w.filled ? `${c1(w.avg)}${slip > 0.0005 ? ` (${(slip * 100).toFixed(1)}¢ slippage)` : ''}` : '-'}</Row>}
        <Row k="Margin">{money(margin)}</Row>
        <Row k={`Fee (${kind === 'limit' && postOnly ? 'maker 0.5' : 'taker 3.5'} bps)`}>{money(fee)}</Row>
        <Row k="Liquidation price"><span className={liq !== null ? 'text-down' : ''}>{size ? (liq === null ? 'None in 0-100¢' : c1(liq)) : '-'}</span></Row>
        <Row k="Buying power">{money(h.free * 5)}</Row>
        {kind === 'event' && <Row k="To arm (15 min)">{premium === null ? '-' : money(premium)}</Row>}
        {kind === 'event' && <Row k="With what you hold">{meets ?? '-'}</Row>}
      </dl>

      {kind !== 'event' && <Scenario feed={feed} delta={buy ? size : -size} entry={fillPrice} />}

      <div className="mt-auto" />
      <button disabled={busy || !ready} onClick={() => void submit()}
        className={clsx('mt-4 h-13 w-full rounded-[14px] py-3.5 text-[16px] font-semibold capitalize disabled:opacity-50', kind === 'event' ? 'pill-accent' : buy ? 'pill-yes' : 'pill-no')}>
        {busy ? (x.session ? 'Signing' : 'Check your wallet') : !x.wallet ? 'Connect wallet' : kind === 'event' ? 'Set trigger' : `${side} ${feed.short}`}
      </button>
      <p role={error ? 'alert' : undefined} className={clsx('mt-2 min-h-[2lh] text-center text-[12px] leading-snug', error ? 'text-down' : refuse ? 'text-warn' : 'text-dim')}>{error ?? refuse ?? (x.session ? 'One-tap: no popup' : 'Each order asks your wallet. One-tap skips it.')}</p>
    </section>
  )
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return <div className="flex justify-between gap-3"><dt className="text-muted">{k}</dt><dd className="text-right tabular-nums">{children}</dd></div>
}

/** The scenario ticket: the position after this order, if each side scores next or nothing happens. */
function Scenario({ feed, delta, entry, card = false }: { feed: Feed; delta: number; entry: number; card?: boolean }) {
  const x = useExchange()
  const { game: g } = useGame()
  const now: Prices | null = useMemo(() => {
    const get = (r: Result) => x.fs.feeds.find((f) => f.result === r)?.price ?? null
    const home = get('home'), away = get('away'), draw = g.league === 'epl' ? get('draw') : 0
    return home === null || away === null || draw === null ? null : { home, away, draw }
  }, [x.fs.feeds, g.league])
  // Soccer has three cases and the NFL five: the box keeps that many rows, '-' until it can say.
  const sc = now && feed.result !== 'share' ? scenarios(g, now) : null
  const rows = g.league === 'epl' ? 3 : 5
  const box = card ? 'mt-3' : 'mt-4 rounded-[14px] border border-line p-3'
  const list = clsx('space-y-1.5', card ? 'text-[14px]' : 'mt-2 text-[13px]')
  if (!sc || !delta || feed.result === 'share') {
    return (
      <div className={box}>
        {!card && <p className="text-[12px] font-medium text-second">If this happens next <span className="font-normal text-muted">(estimate)</span></p>}
        <ul className={list}>
          {Array.from({ length: rows }, (_, i) => (
            <li key={i} className="flex items-center justify-between gap-2"><span className="truncate text-second">{sc?.cases[i]?.label ?? '-'}</span><span className="text-muted">-</span></li>
          ))}
        </ul>
      </div>
    )
  }
  const result = feed.result
  const held = x.acct.cross.find((p) => p.result === feed.result)
  const size = (held?.size ?? 0) + delta
  const avg = held && Math.sign(delta) === Math.sign(held.size) ? (held.entry * Math.abs(held.size) + entry * Math.abs(delta)) / Math.abs(size) : held && Math.sign(size) === Math.sign(held.size) ? held.entry : entry
  const pos: Position = { result: feed.result, size, entry: avg, funding: 0, tp: null, sl: null, opened: 0 }
  const liq = liquidationPrice(x.acct, x.fs, feed.result, pos)
  return (
    <div className={box}>
      {!card ? <p className="text-[12px] font-medium text-second">If this happens next <span className="font-normal text-muted">(estimate{sc.assumed ? ', clock unknown' : ''})</span></p>
        : sc.assumed ? <p className="mb-2 text-[12px] text-dim">The clock is unknown, so this assumes the middle of the game.</p> : null}
      <ul className={list}>
        {sc.cases.map((cs) => {
          const p = cs.prices[result]
          const pnl = size * (p - avg)
          const liquidated = liq !== null && (size > 0 ? p <= liq : p >= liq)
          return (
            <li key={cs.key} className="flex items-center justify-between gap-2">
              <span className="truncate text-second">{cs.label}</span>
              <span className="shrink-0 tabular-nums">
                <span className="text-muted">{cents(p)}</span>{' '}
                <span className={clsx('font-medium', liquidated ? 'text-down' : pnl >= 0 ? 'text-up' : 'text-down')}>{liquidated ? 'Liquidated' : money(pnl, true)}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function Health() {
  const x = useExchange()
  const h = health(x.acct, x.fs)
  const pct = h.initial > 0 ? Math.min(100, (h.ec / h.initial) * 100) : 100
  return (
    <section aria-label="Account health" className="puff rounded-[24px] p-5">
      <div className="flex items-center justify-between">
        <p className="text-[13px] text-muted">Cross account</p>
        <span className={clsx('inline-flex items-center gap-1.5 text-[13px] font-medium', h.tier === 0 ? 'text-up' : h.tier <= 2 ? 'text-warn' : 'text-down')}>
          <span aria-hidden className={clsx('size-1.5 rounded-full', h.tier === 0 ? 'bg-up' : h.tier <= 2 ? 'bg-warn' : 'bg-down')} />{TIER_LABEL[h.tier]}
        </span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-tint/[0.08]" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Collateral against initial margin">
        <div className={clsx('h-full rounded-full transition-[width]', h.tier === 0 ? 'bg-up' : h.tier <= 2 ? 'bg-warn' : 'bg-down')} style={{ width: `${pct}%` }} />
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-[13px]">
        <div><dt className="text-muted">Collateral</dt><dd className="font-medium tabular-nums">{money(h.ec)}</dd></div>
        <div><dt className="text-muted">Unrealised</dt><dd className={clsx('font-medium tabular-nums', h.upnl >= 0 ? 'text-up' : 'text-down')}>{money(h.upnl, true)}</dd></div>
        <div><dt className="text-muted">Initial margin</dt><dd className="tabular-nums">{money(h.initial)}</dd></div>
        <div><dt className="text-muted">Maintenance</dt><dd className="tabular-nums">{money(h.maintenance)}</dd></div>
        <div><dt className="text-muted">Leverage</dt><dd className="tabular-nums">{Number.isFinite(h.leverage) ? `${h.leverage.toFixed(2)}x` : '-'}</dd></div>
        <div><dt className="text-muted">Funding so far</dt><dd className="tabular-nums">{money(x.acct.funding, true)}</dd></div>
      </dl>
    </section>
  )
}

type Tab = 'positions' | 'orders' | 'triggers' | 'fills'

function Bottom() {
  const x = useExchange()
  const [tab, setTab] = useState<Tab>('positions')
  const counts: Record<Tab, number> = { positions: x.acct.cross.length + x.acct.isolated.length, orders: x.acct.orders.length, triggers: x.acct.triggers.length, fills: 0 }
  return (
    <section aria-label="Your trading" className="puff rounded-[24px] p-5">
      <div role="tablist" aria-label="Your trading" className="scrollbar-hide flex gap-5 overflow-x-auto border-b border-line pb-2">
        {([['positions', 'Positions'], ['orders', 'Open orders'], ['triggers', 'Triggers'], ['fills', 'Fills']] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={clsx('flex shrink-0 items-center gap-1 text-[15px] font-medium', tab === k ? 'text-ink' : 'text-dim')}>
            {label}{counts[k] > 0 && <span className="text-[12px] text-muted tabular-nums">{counts[k]}</span>}
          </button>
        ))}
      </div>
      <div className="mt-2 overflow-x-auto">
        {tab === 'positions' && <Positions />}
        {tab === 'orders' && <Orders />}
        {tab === 'triggers' && <Triggers />}
        {tab === 'fills' && <Fills />}
      </div>
    </section>
  )
}

const Empty = ({ children }: { children: ReactNode }) => <p className="py-8 text-center text-[14px] text-muted">{children}</p>
const name = (x: ReturnType<typeof useExchange>, r: Result) => x.fs.feeds.find((f) => f.result === r)?.short ?? r

function Positions() {
  const x = useExchange()
  const [edit, setEdit] = useState<Result | null>(null)
  if (!x.acct.cross.length && !x.acct.isolated.length) return <Empty>No positions yet.</Empty>
  const close = (r: Result, share = 1) => void x.act(`close ${share} ${r}`, 0, { kind: 'close', result: r, share })
  return (
    <table className="w-full min-w-[720px] text-[13px] tabular-nums">
      <thead className="text-left text-[12px] text-muted">
        <tr><th className="py-2 font-normal">Market</th><th className="font-normal">Size</th><th className="font-normal">Entry</th><th className="font-normal">Mark</th><th className="font-normal">Liq.</th><th className="font-normal">PnL</th><th className="font-normal">Funding</th><th className="font-normal">TP / SL</th><th /></tr>
      </thead>
      <tbody className="divide-y divide-line">
        {x.acct.cross.map((p) => {
          const m = markOf(x.fs, p.result) ?? p.entry
          const pnl = p.size * (m - p.entry)
          const liq = liquidationPrice(x.acct, x.fs, p.result)
          return (
            <tr key={p.result}>
              <td className="py-2.5 font-medium">{name(x, p.result)} <span className="text-[11px] text-muted">cross</span></td>
              <td className={p.size > 0 ? 'text-up' : 'text-down'}>{p.size > 0 ? 'Long' : 'Short'} {n2(Math.abs(p.size))}</td>
              <td>{c1(p.entry)}</td><td>{c1(m)}</td><td className="text-down">{c1(liq)}</td>
              <td className={pnl >= 0 ? 'text-up' : 'text-down'}>{money(pnl, true)} <span className="text-[11px]">{p.entry ? `${((pnl / (Math.abs(p.size) * p.entry)) * 100).toFixed(1)}%` : ''}</span></td>
              <td>{money(p.funding, true)}</td>
              <td>{edit === p.result ? <TpSl p={p} done={() => setEdit(null)} /> : <button onClick={() => setEdit(p.result)} className="text-accent">{p.tp || p.sl ? `${c1(p.tp)} / ${c1(p.sl)}` : 'Add'}</button>}</td>
              <td className="whitespace-nowrap text-right">
                <button onClick={() => close(p.result, 0.5)} className={clsx(textAction, 'mr-4')}>Close 50%</button>
                <button onClick={() => close(p.result)} className={textAction}>Close</button>
              </td>
            </tr>
          )
        })}
        {x.acct.isolated.map((i) => {
          const ih = isoHealth(i, x.fs)
          return (
            <tr key={i.id}>
              <td className="py-2.5 font-medium">{name(x, i.result)} <span className="text-[11px] text-accent">{i.label}{i.covered ? ', covered' : ''}</span></td>
              <td className={i.size > 0 ? 'text-up' : 'text-down'}>{i.size > 0 ? 'Long' : 'Short'} {n2(Math.abs(i.size))}</td>
              <td>{c1(i.entry)}</td><td>{c1(markOf(x.fs, i.result))}</td><td className="text-muted">{i.covered ? 'Never' : '-'}</td>
              <td className={ih.upnl >= 0 ? 'text-up' : 'text-down'}>{money(ih.upnl, true)}</td>
              <td>{money(i.funding, true)}</td><td className="text-muted">{money(i.collateral)} held</td>
              <td className="text-right"><button onClick={() => void x.act(`close ${i.id}`, 0, { kind: 'closeIso', id: i.id })} className={textAction}>Close</button></td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function TpSl({ p, done }: { p: Position; done: () => void }) {
  const x = useExchange()
  const [tp, setTp] = useState(p.tp ? (p.tp * 100).toFixed(1) : '')
  const [sl, setSl] = useState(p.sl ? (p.sl * 100).toFixed(1) : '')
  return (
    <form className="flex items-center gap-1" onSubmit={(e) => {
      e.preventDefault()
      void x.act(`tpsl ${p.result}`, 0, { kind: 'tpsl', result: p.result, tp: tp ? Number(tp) / 100 : null, sl: sl ? Number(sl) / 100 : null }).then(done)
    }}>
      <input aria-label="Take profit, cents" placeholder="TP" value={tp} onChange={(e) => setTp(e.target.value)} className="well h-7 w-14 rounded-md px-1.5 text-[12px]" />
      <input aria-label="Stop loss, cents" placeholder="SL" value={sl} onChange={(e) => setSl(e.target.value)} className="well h-7 w-14 rounded-md px-1.5 text-[12px]" />
      <button className="text-[12px] font-medium text-accent">Set</button>
    </form>
  )
}

function Orders() {
  const x = useExchange()
  if (!x.acct.orders.length) return <Empty>No resting orders.</Empty>
  return (
    <ul className="divide-y divide-line text-[13px] tabular-nums">
      {x.acct.orders.map((o) => (
        <li key={o.id} className="flex items-center justify-between py-2.5">
          <span><span className={o.side === 'buy' ? 'text-up' : 'text-down'}>{o.side === 'buy' ? 'Bid' : 'Offer'}</span> {n2(o.size)} {name(x, o.result)} at {c1(o.price)}{o.reduceOnly && <span className="text-muted"> · reduce only</span>}</span>
          <button onClick={() => void x.act(`cancel ${o.id}`, 0, { kind: 'cancelOrder', id: o.id })} className={textAction}>Cancel</button>
        </li>
      ))}
    </ul>
  )
}

function Triggers() {
  const x = useExchange()
  const { game: g } = useGame()
  if (!x.acct.triggers.length) return <Empty>No triggers. Use “On a play” in the order form: close if they score, or go long the moment your side does.</Empty>
  return (
    <ul className="divide-y divide-line text-[13px]">
      {x.acct.triggers.map((t) => (
        <li key={t.id} className="flex items-center justify-between gap-3 py-2.5">
          <span>{triggerText(t, { home: g.home.short, away: g.away.short }, name(x, t.result))}
            <span className={clsx('ml-2 text-[12px] font-medium', t.waiting ? 'text-warn' : 'text-muted')}>{t.waiting ? 'Fired, waiting for a Live price' : armedText(t, x.fs.now)}</span>
            {meetsPosition(x.acct.cross.find((p) => p.result === t.result), t.do) && <span className="ml-2 text-[12px] text-dim">{meetsPosition(x.acct.cross.find((p) => p.result === t.result), t.do)}</span>}
          </span>
          <button onClick={() => void x.act(`cancel ${t.id}`, 0, { kind: 'cancelTrigger', id: t.id })} className={textAction}>Cancel</button>
        </li>
      ))}
    </ul>
  )
}

const VIA = { session: 'one-tap', wallet: 'wallet', keeper: 'keeper' } as const

function Fills() {
  const x = useExchange()
  if (!x.acct.fills.length) return <Empty>No fills yet.</Empty>
  return (
    <table className="w-full min-w-[620px] text-[13px] tabular-nums">
      <thead className="text-left text-[12px] text-muted"><tr><th className="py-2 font-normal">What</th><th className="font-normal">Size</th><th className="font-normal">Price</th><th className="font-normal">Fee</th><th className="font-normal">PnL</th><th className="font-normal">Signed by</th></tr></thead>
      <tbody className="divide-y divide-line">
        {x.acct.fills.slice(0, 40).map((f) => (
          <tr key={f.id}>
            <td className="py-2">{f.product === 'swing' ? 'Swing · ' : ''}{f.what} <span className="text-muted">{name(x, f.result)}</span></td>
            <td className={f.size >= 0 ? 'text-up' : 'text-down'}>{n2(f.size)}</td>
            <td>{c1(f.price)}</td><td>{money(f.fee)}</td>
            <td className={f.pnl === null ? 'text-muted' : f.pnl >= 0 ? 'text-up' : 'text-down'}>{f.pnl === null ? '-' : money(f.pnl, true)}</td>
            <td className="text-muted">{VIA[f.via]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
