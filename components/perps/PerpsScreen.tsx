'use client'

// Perps on win chance, laid out the way Phoenix lays out a market: the market
// bar, the chart, the book and the order form side by side, positions under
// them. Gameday's own pieces sit in the same places: event triggers in the
// order form, the scenario ticket under it, the goal guard on the market bar,
// the venues behind the index, and Lock profit beside your positions.

import clsx from 'clsx'
import { useMemo, useState, type ReactNode } from 'react'
import { cents } from '@/lib/model/format'
import type { FeedEvent } from '@/lib/model/types'
import { scenarios, type Prices } from '@/lib/model/scenario'
import {
  cancelOrder, cancelTrigger, closeIsolated, closePerp, health, isoHealth, liquidationPrice, markOf, maxLeverage, money, perpsBook,
  placePerp, addTrigger, setTpSl, triggerText, FUNDING_8H, MAKER, TAKER, TIER_LABEL, type Position, type TriggerOn,
} from '@/lib/sim/exchange'
import { walk, sizeFor, type Book } from '@/lib/sim/book'
import type { Feed, Result } from '@/lib/sim/feed'
import { LineChart, type Level, type Pin } from '../screens/charts'
import { useGame } from '../screens/data'
import { useExchange } from '../trade/exchange'
import { AccountCard, clock, FeedBadge, GameBar, ResultPicker, Toast, usePicked, VenueStrip } from '../trade/parts'
import { LockProfit } from '../trade/LockProfit'

const c1 = (p: number | null | undefined) => (p === null || p === undefined ? '-' : `${(p * 100).toFixed(1)}¢`)
const n2 = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })

export function PerpsScreen() {
  const feed = usePicked()
  const [price, setPrice] = useState<number | null>(null)
  return (
    <div>
      <GameBar />
      <Toast />
      <MarketBar feed={feed} />
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_260px_340px]">
        <div className="min-w-0 space-y-4">
          <Chart feed={feed} />
          <VenueStrip feed={feed} />
        </div>
        <OrderBook feed={feed} onPick={setPrice} />
        <div className="space-y-4 lg:row-span-2">
          <OrderForm feed={feed} price={price} setPrice={setPrice} />
          <Health />
          <AccountCard />
        </div>
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Bottom />
          <LockProfit />
        </div>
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
      <ResultPicker />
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

function Chart({ feed }: { feed: Feed }) {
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
  if (held) levels.push({ v: held.entry, label: 'Entry', color: '#6E6E73' })
  if (liq !== null) levels.push({ v: liq, label: 'Liq.', color: '#DC3C39' })
  if (held?.tp) levels.push({ v: held.tp, label: 'TP', color: '#3DA046' })
  if (held?.sl) levels.push({ v: held.sl, label: 'SL', color: '#C4302F' })
  return (
    <section aria-label="Chart" className="puff rounded-[24px] p-4">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-[15px] font-medium">{feed.label}, index</p>
        <p className="text-[12px] text-muted">{x.replay ? 'This replay' : 'Last hour'} · scoring plays pinned</p>
      </div>
      <LineChart pts={feed.line} fmt={(v) => c1(v)} pins={pins} levels={levels} className="h-[300px] md:h-[360px]" label={`${feed.label} index over time`} />
    </section>
  )
}

function OrderBook({ feed, onPick }: { feed: Feed; onPick: (p: number) => void }) {
  const x = useExchange()
  const book = perpsBook(x.fs, feed.result, x.acct)
  const max = Math.max(book.asks.at(-1)?.total ?? 1, book.bids.at(-1)?.total ?? 1)
  const asks = book.asks.slice(0, 9).reverse()
  const bids = book.bids.slice(0, 9)
  const mine = new Set(x.acct.orders.filter((o) => o.result === feed.result).map((o) => o.price.toFixed(3)))
  const row = (l: Book['asks'][number], side: 'ask' | 'bid') => (
    <button key={`${side}${l.price}`} onClick={() => onPick(l.price)} title="Use this price"
      className="relative grid w-full grid-cols-3 px-3 py-[3px] text-[13px] tabular-nums hover:bg-black/[0.03]">
      <span className={clsx('absolute inset-y-0 right-0', side === 'ask' ? 'bg-down/[0.08]' : 'bg-up/[0.08]')} style={{ width: `${(l.total / max) * 100}%` }} aria-hidden />
      <span className={clsx('relative text-left', side === 'ask' ? 'text-down' : 'text-up')}>{mine.has(l.price.toFixed(3)) && '● '}{(l.price * 100).toFixed(1)}</span>
      <span className="relative text-right">{n2(l.size)}</span>
      <span className="relative text-right text-muted">{n2(l.total)}</span>
    </button>
  )
  return (
    <section aria-label="Order book" className="puff overflow-hidden rounded-[24px] py-3">
      <div className="flex items-center justify-between px-3 pb-2">
        <p className="text-[15px] font-medium">Order book</p>
        <span className="text-[11px] text-muted" title="The house vault takes the other side of every trade, up to its cap. It leans its prices against what it already holds.">
          {book.paused ? 'house vault' : `house vault ${Math.round(Math.abs(book.u) * 100)}% ${book.u > 0.005 ? 'long' : book.u < -0.005 ? 'short' : 'flat'}`}
        </span>
      </div>
      <div className="grid grid-cols-3 px-3 pb-1 text-[11px] text-muted"><span>Price ¢</span><span className="text-right">Size</span><span className="text-right">Total</span></div>
      {book.paused ? (
        <p className="px-3 py-10 text-center text-[14px] text-muted">{feed.status === 'final' ? 'Settled.' : 'Quotes pulled while the Feed is halted.'}</p>
      ) : (
        <>
          {asks.map((l) => row(l, 'ask'))}
          <div className="my-1 flex items-center justify-between border-y border-line bg-black/[0.02] px-3 py-1.5 text-[13px] tabular-nums">
            <span className="font-semibold">{c1(feed.price)}</span>
            <span className="text-muted">spread {((book.spread) * 100).toFixed(1)}¢</span>
          </div>
          {bids.map((l) => row(l, 'bid'))}
        </>
      )}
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

  const book = perpsBook(x.fs, feed.result, x.acct)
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
  const after: Position | undefined = size ? (() => {
    const signed = buy ? size : -size
    const next = (held?.size ?? 0) + signed
    const entry = !held ? fillPrice : Math.sign(signed) === Math.sign(held.size) ? (held.entry * Math.abs(held.size) + fillPrice * size) / Math.abs(next) : Math.sign(next) !== Math.sign(held.size) ? fillPrice : held.entry
    return { result: feed.result, size: next, entry, funding: 0, tp: null, sl: null, opened: x.fs.now }
  })() : undefined
  const liq = after ? liquidationPrice({ ...x.acct, cash: x.acct.cash - fee }, x.fs, feed.result, after) : null
  const slip = kind === 'market' && w.filled ? Math.abs(w.avg - (levels[0]?.price ?? w.avg)) : 0

  const setFromPct = (p: number) => { setPct(p); setSizeText(p ? String(Math.floor(maxSize * (p / 100))) : '') }

  const submit = async () => {
    setBusy(true); setError(null)
    const names = { home: g.home.short, away: g.away.short }
    let r: { ok: boolean; message: string }
    if (kind === 'event') {
      const trig: TriggerOn = on === 'nextScoreBy' ? { kind: on, side: nextBy } : on === 'scoreIs' ? { kind: on, home: Number(scoreH) || 0, away: Number(scoreA) || 0 } : { kind: on } as TriggerOn
      const t = { result: feed.result, on: trig, do: act === 'close' ? { kind: 'close' as const } : { kind: 'open' as const, side, size }, slippage: 0.05 }
      r = await x.run(triggerText(t, names, feed.short), act === 'close' ? 0 : margin, (a, via) => addTrigger(a, x.fs, { ...t, via }))
    } else {
      const tpN = tp ? Number(tp) / 100 : null, slN = sl ? Number(sl) / 100 : null
      r = await x.run(`${side} ${size} ${feed.short} ${kind}${kind === 'limit' ? ` @ ${limitPrice}` : ''}`, reduceOnly ? 0 : margin + fee, (a, via) => placePerp(a, x.fs, {
        result: feed.result, side: buy ? 'buy' : 'sell', size, type: kind, price: kind === 'limit' ? limitPrice : undefined,
        reduceOnly, postOnly, tp: tpsl ? tpN : undefined, sl: tpsl ? slN : undefined, via,
      }))
    }
    setBusy(false)
    if (!r.ok) setError(r.message)
    else { setSizeText(''); setPct(0) }
  }

  const ready = kind === 'event' ? act === 'close' || size > 0 : size > 0
  return (
    <section aria-label="Order" className="puff rounded-[24px] p-4">
      <div className="grid grid-cols-2 gap-1.5 rounded-[14px] bg-black/[0.04] p-1">
        {(['long', 'short'] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} aria-pressed={side === s}
            className={clsx('h-10 rounded-[11px] text-[15px] font-semibold capitalize', side === s ? (s === 'long' ? 'pill-yes' : 'pill-no') : 'text-muted')}>{s}</button>
        ))}
      </div>
      <div role="tablist" aria-label="Order type" className="mt-3 flex gap-4 px-1">
        {([['market', 'Market'], ['limit', 'Limit'], ['event', 'On a play']] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={kind === k} onClick={() => setKind(k)} className={clsx('h-8 text-[15px] font-medium', kind === k ? 'text-ink' : 'text-dim')}>
            {label}{k === 'event' && <span className="ml-1 rounded bg-accent/10 px-1 text-[10px] font-semibold text-accent">NEW</span>}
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
            <div className="grid grid-cols-2 gap-1.5">
              {(['home', 'away'] as const).map((s) => <button key={s} onClick={() => setNextBy(s)} aria-pressed={nextBy === s} className={clsx('h-9 rounded-[10px] text-[13px] font-medium', nextBy === s ? 'pill-on' : 'pill')}>{g[s].short}</button>)}
            </div>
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
          <div className="grid grid-cols-2 gap-1.5">
            <button onClick={() => setAct('open')} aria-pressed={act === 'open'} className={clsx('h-9 rounded-[10px] text-[13px] font-medium capitalize', act === 'open' ? 'pill-on' : 'pill')}>{side} {feed.short}</button>
            <button onClick={() => setAct('close')} aria-pressed={act === 'close'} className={clsx('h-9 rounded-[10px] text-[13px] font-medium', act === 'close' ? 'pill-on' : 'pill')}>Close my {feed.short}</button>
          </div>
          <p className="text-[12px] leading-snug text-muted">Fills at the first Live price after the play (the goal guard waits for the venues to agree), within 5%. Only plays after you place it count.</p>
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
            <input type="range" min={0} max={100} step={5} value={pctUsed} onChange={(e) => setFromPct(Number(e.target.value))} aria-label="Share of buying power" className="w-full accent-[#177AEB]" />
            <div className="flex justify-between text-[11px] text-muted tabular-nums"><span>0%</span><span>{pctUsed}% of buying power</span><span>5x</span></div>
          </div>
        </>
      )}

      {kind !== 'event' && (
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-[13px]">
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} className="accent-[#177AEB]" /> Reduce only</label>
          {kind === 'limit' && <label className="flex items-center gap-1.5"><input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} className="accent-[#177AEB]" /> Post only</label>}
          <label className="flex items-center gap-1.5"><input type="checkbox" checked={tpsl} onChange={(e) => setTpslOpen(e.target.checked)} className="accent-[#177AEB]" /> TP / SL</label>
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
      </dl>

      {size > 0 && kind !== 'event' && <Scenario feed={feed} delta={buy ? size : -size} entry={fillPrice} />}

      {error && <p role="alert" className="mt-3 text-[14px] text-down">{error}</p>}
      <button disabled={busy || !ready} onClick={() => void submit()}
        className={clsx('mt-4 h-13 w-full rounded-[14px] py-3.5 text-[16px] font-semibold capitalize disabled:opacity-50', kind === 'event' ? 'pill-accent' : buy ? 'pill-yes' : 'pill-no')}>
        {busy ? (x.session ? 'Signing' : 'Check Solflare') : !x.wallet ? 'Connect Solflare' : kind === 'event' ? 'Set trigger' : `${side} ${feed.short}`}
      </button>
      <p className="mt-2 text-center text-[12px] text-dim">{x.session ? 'One-tap: no popup' : 'Each order asks Solflare. One-tap skips it.'}</p>
    </section>
  )
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return <div className="flex justify-between gap-3"><dt className="text-muted">{k}</dt><dd className="text-right tabular-nums">{children}</dd></div>
}

/** The scenario ticket: the position after this order, if each side scores next or nothing happens. */
function Scenario({ feed, delta, entry }: { feed: Feed; delta: number; entry: number }) {
  const x = useExchange()
  const { game: g } = useGame()
  const now: Prices | null = useMemo(() => {
    const get = (r: Result) => x.fs.feeds.find((f) => f.result === r)?.price ?? null
    const home = get('home'), away = get('away'), draw = g.league === 'epl' ? get('draw') : 0
    return home === null || away === null || draw === null ? null : { home, away, draw }
  }, [x.fs.feeds, g.league])
  if (!now) return null
  const sc = scenarios(g, now)
  if (!sc) return null
  const held = x.acct.cross.find((p) => p.result === feed.result)
  const size = (held?.size ?? 0) + delta
  const avg = held && Math.sign(delta) === Math.sign(held.size) ? (held.entry * Math.abs(held.size) + entry * Math.abs(delta)) / Math.abs(size) : held && Math.sign(size) === Math.sign(held.size) ? held.entry : entry
  const pos: Position = { result: feed.result, size, entry: avg, funding: 0, tp: null, sl: null, opened: 0 }
  const liq = liquidationPrice(x.acct, x.fs, feed.result, pos)
  return (
    <div className="mt-4 rounded-[14px] border border-line p-3">
      <p className="text-[12px] font-medium text-second">If this happens next <span className="font-normal text-muted">(estimate{sc.assumed ? ', clock unknown' : ''})</span></p>
      <ul className="mt-2 space-y-1.5 text-[13px]">
        {sc.cases.map((cs) => {
          const p = cs.prices[feed.result]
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
    <section aria-label="Account health" className="flat rounded-[20px] p-4">
      <div className="flex items-center justify-between">
        <p className="text-[13px] text-muted">Cross account</p>
        <span className={clsx('rounded-full px-2 py-0.5 text-[12px] font-semibold', h.tier === 0 ? 'bg-up/10 text-up' : h.tier <= 2 ? 'bg-[#fff4e5] text-[#8a4b00]' : 'bg-down/10 text-down')}>
          {TIER_LABEL[h.tier]}
        </span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-black/[0.06]" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Collateral against initial margin">
        <div className={clsx('h-full rounded-full transition-[width]', h.tier === 0 ? 'bg-up' : h.tier <= 2 ? 'bg-[#e8a33d]' : 'bg-down')} style={{ width: `${pct}%` }} />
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
    <section aria-label="Your trading" className="puff rounded-[24px] p-4">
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
  const close = (r: Result, share = 1) => void x.run(`close ${share} ${r}`, 0, (a, via) => closePerp(a, x.fs, r, via, share))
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
                <button onClick={() => close(p.result, 0.5)} className="pill mr-1 h-8 rounded-full px-3 text-[12px] font-medium">50%</button>
                <button onClick={() => close(p.result)} className="pill h-8 rounded-full px-3 text-[12px] font-medium">Close</button>
              </td>
            </tr>
          )
        })}
        {x.acct.isolated.map((i) => {
          const ih = isoHealth(i, x.fs)
          return (
            <tr key={i.id}>
              <td className="py-2.5 font-medium">{name(x, i.result)} <span className="rounded bg-accent/10 px-1 text-[11px] text-accent">{i.label}{i.covered ? ', covered' : ''}</span></td>
              <td className={i.size > 0 ? 'text-up' : 'text-down'}>{i.size > 0 ? 'Long' : 'Short'} {n2(Math.abs(i.size))}</td>
              <td>{c1(i.entry)}</td><td>{c1(markOf(x.fs, i.result))}</td><td className="text-muted">{i.covered ? 'Never' : '-'}</td>
              <td className={ih.upnl >= 0 ? 'text-up' : 'text-down'}>{money(ih.upnl, true)}</td>
              <td>{money(i.funding, true)}</td><td className="text-muted">{money(i.collateral)} held</td>
              <td className="text-right"><button onClick={() => void x.run(`close ${i.id}`, 0, (a, via) => closeIsolated(a, x.fs, i.id, via))} className="pill h-8 rounded-full px-3 text-[12px] font-medium">Close</button></td>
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
      void x.run(`tpsl ${p.result}`, 0, (a) => ({ a: setTpSl(a, p.result, tp ? Number(tp) / 100 : null, sl ? Number(sl) / 100 : null), ok: true, message: 'TP / SL set' })).then(done)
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
          <button onClick={() => void x.run(`cancel ${o.id}`, 0, (a) => ({ a: cancelOrder(a, o.id), ok: true, message: 'Cancelled' }))} className="pill h-8 rounded-full px-3 text-[12px] font-medium">Cancel</button>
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
            <span className={clsx('ml-2 rounded px-1.5 py-0.5 text-[11px] font-medium', t.waiting ? 'bg-[#fff4e5] text-[#8a4b00]' : 'bg-black/[0.05] text-muted')}>{t.waiting ? 'Fired, waiting for a Live price' : 'Armed'}</span>
          </span>
          <button onClick={() => void x.run(`cancel ${t.id}`, 0, (a) => ({ a: cancelTrigger(a, t.id), ok: true, message: 'Trigger cancelled' }))} className="pill h-8 shrink-0 rounded-full px-3 text-[12px] font-medium">Cancel</button>
        </li>
      ))}
    </ul>
  )
}

const VIA = { session: 'one-tap', wallet: 'Solflare', keeper: 'keeper' } as const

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
