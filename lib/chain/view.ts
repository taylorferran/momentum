// Chain state in the shapes the Swing and Perps screens already draw: the Feed
// set with the on-chain price and status laid over the venues' line, the
// trader's account (positions, orders, triggers, Swing holdings), the book and
// a Swing window's quote. Pure and client-safe.

import type { Address } from '@solana/kit'
import type { Book } from '../sim/book'
import type { Feed, FeedSet, Result } from '../sim/feed'
import { ARM_S } from '../sim/premium'
import { swingQuote as houseSwing } from '../sim/house'
import { emptyAccount, swingQuote as simQuote, type Account, type Ctx, type Fill, type Hold, type Isolated, type Note, type Order, type Position, type Quote, type Trigger, type TriggerOn, type Window } from '../sim/exchange'
import { FEED_STATUS, type ConditionalAcct, type PositionAcct, type TraderAcct } from './accounts'
import { UNITS } from './programs'
import type { ChainGame, PerpsSide, SwingWindow } from './game'

/** What this browser remembers about its own chain trades: the fills it sent and what each Swing window cost. */
export interface Ledger {
  v: 1
  fills: Fill[]
  notes: Note[]
  /** Window key -> dollars paid in, and dollars collected. */
  costs: Record<string, number>
  paid: Record<string, number>
  /** Window key -> shares bought less sold here, to show what a window paid once the bot has settled it (and the chain holds none). */
  shares?: Record<string, { up: number; down: number }>
  n: number
}
export const emptyLedger = (): Ledger => ({ v: 1, fills: [], notes: [], costs: {}, paid: {}, n: 0 })

/** A Live Feed with no publish for longer than this is the oracle being down (the Perps program's STALE_FEED_S). */
export const STALE_S = 60
const ppm = (n: number) => n / UNITS.ppm
const contracts = (lots: bigint) => Number(lots) / UNITS.lotsPerContract

/**
 * The Feed set with each result's on-chain price, TWAP and status; a result not on chain yet is
 * shown halted. The share has a Feed and no Perps market, so it needs only the Feed.
 */
export function chainFeeds(fs: FeedSet, cg: ChainGame | null): FeedSet {
  if (!cg) return fs
  let playSeq = 0
  const over = (f: Feed): Feed => {
    const s = cg.sides.find((x) => x.addrs.result === f.result)
    const cf = s?.feed
    if (!cf || (!s.market && f.result !== 'share')) return { ...f, status: 'halted' as const, reason: 'Not open on devnet yet: the bot opens each market before the game' }
    playSeq = Math.max(playSeq, cf.play_seq)
    if (cf.publish_ts === 0n) return { ...f, status: 'halted' as const, reason: 'Waiting for the first price from the oracle' }
    let status = FEED_STATUS[cf.status] ?? 'halted'
    const price = ppm(cf.status === 2 ? cf.final_ppm : cf.price_ppm)
    // Live on chain but no publish for a while: the oracle (the bot) is down. The program refuses
    // new positions on a Feed this old (StaleFeed), so the page says so rather than show it Live.
    const age = fs.now - Number(cf.publish_ts)
    const offline = status === 'live' && age > STALE_S
    if (offline) status = 'halted'
    const line = f.line.length && f.line.at(-1)![0] >= fs.now ? f.line : [...f.line, [fs.now, price] as [number, number]]
    return {
      ...f, price, twap: ppm(cf.twap_ppm), spread: ppm(cf.spread_ppm), status, line,
      reason: offline ? `Market maker offline: no price on chain for ${age < 120 ? `${Math.round(age)} s` : `${Math.round(age / 60)} min`}. New positions wait until it’s back`
        : status === 'halted' ? (f.status === 'halted' ? f.reason : 'Halted by the oracle') : status === 'final' ? 'Full time' : null,
      final: status === 'final' ? finalOf(cf.final_ppm) : null,
    }
  }
  const feeds = fs.feeds.map(over)
  // The share's play count is the same game's: it only counts when its Feed is read.
  const share = cg.sides.some((x) => x.addrs.result === 'share') ? over(fs.share) : fs.share
  return { ...fs, feeds, share, playSeq }
}

const finalOf = (n: number): Feed['final'] => (n >= UNITS.ppm ? 1 : n <= 0 ? 0 : 0.5)

const entryOf = (p: PositionAcct) => (p.lots === 0n ? 0 : (Number(p.quote) * 100) / Math.abs(Number(p.lots)) / UNITS.ppm)

function triggerOn(c: ConditionalAcct): TriggerOn | null {
  switch (c.trigger) {
    case 3: return { kind: 'homeScores' }
    case 4: return { kind: 'awayScores' }
    case 5: return { kind: 'nextScoreBy', side: c.param_a === 1 ? 'away' : 'home' }
    case 6: return { kind: 'periodEnds' }
    case 7: return { kind: 'scoreIs', home: c.param_a, away: c.param_b }
    default: return null
  }
}

/** The trader's account for one game, from its cross and isolated Perps accounts, its Swing tokens and this browser's ledger. */
export function chainAccount(cg: ChainGame | null, fs: FeedSet, ledger: Ledger): Account {
  const a: Account = { ...emptyAccount(fs.now), fills: ledger.fills, notes: ledger.notes, n: ledger.n }
  if (!cg?.holder) return a
  const byMarket = new Map<string, PerpsSide>(cg.sides.map((s) => [s.addrs.market, s]))
  const cross = cg.holder.cross.acct
  a.cash = cross ? Number(cross.collateral) / UNITS.share : 0
  if (cross) {
    for (const p of cross.positions) {
      const s = byMarket.get(p.market)
      if (!s || p.lots === 0n) continue
      const tpsl = (code: number) => cross.conditionals.find((c) => c.active && c.market === p.market && c.trigger === code)
      a.cross.push({
        result: s.addrs.result, size: contracts(p.lots), entry: entryOf(p), funding: 0,
        tp: tpsl(1) ? ppm(tpsl(1)!.trigger_price_ppm) : null, sl: tpsl(2) ? ppm(tpsl(2)!.trigger_price_ppm) : null, opened: 0,
      } satisfies Position)
    }
    for (const c of cross.conditionals) {
      const s = byMarket.get(c.market)
      const on = c.active && s ? triggerOn(c) : null
      if (!on || !s) continue
      a.triggers.push({
        id: `${s.addrs.result}:${c.id}`, result: s.addrs.result, on,
        do: c.reduce_only && c.lots === 0n ? { kind: 'close' } : { kind: 'open', side: c.buy ? 'long' : 'short', size: contracts(c.lots) },
        // An event trigger keeps the time it was armed where a price trigger keeps its price.
        slippage: c.slippage_ppm / UNITS.ppm, seq: c.play_seq_at, placed: c.trigger_price_ppm, until: c.trigger_price_ppm + ARM_S, waiting: false, via: 'wallet',
      } satisfies Trigger)
    }
    for (const s of cg.sides) {
      for (const [side, list] of [['buy', s.book?.bids ?? []], ['sell', s.book?.asks ?? []]] as const) {
        for (const o of list) {
          if (o.owner !== cg.holder.cross.addr) continue
          a.orders.push({ id: `${s.addrs.result}:${o.id}`, result: s.addrs.result, side, price: (o.price * UNITS.tick) / UNITS.ppm, size: contracts(o.lots), reduceOnly: (o.tag & 1) === 1, placed: 0, via: 'wallet' } satisfies Order)
        }
      }
    }
  }
  for (const iso of cg.holder.isolated) {
    const t = iso.acct
    if (!t) continue
    for (const p of t.positions) {
      const s = byMarket.get(p.market)
      if (!s || p.lots === 0n) continue
      a.isolated.push({
        id: `iso:${iso.sub}`, result: s.addrs.result, size: contracts(p.lots), entry: entryOf(p), funding: 0, tp: null, sl: null, opened: 0,
        collateral: Number(t.collateral) / UNITS.share, covered: t.covered, label: 'Isolated',
      } satisfies Isolated)
    }
  }
  a.swing = cg.windows.filter((w) => w.market && (w.up + w.down + w.credit.usdc > 1e-9 || ledger.costs[keyOf(w)] !== undefined)).map((w): Hold => {
    const m = w.market!
    const st = m.status
    const k = keyOf(w)
    // Once a window is decided the bot settles it: the shares leave the chain and their value lands in the account.
    const onChain = w.up + w.down + w.credit.usdc > 1e-9
    const sh = ledger.shares?.[k]
    const settled = st !== 0 && !onChain && !!sh
    const up = onChain ? w.up : sh?.up ?? 0, down = onChain ? w.down : sh?.down ?? 0
    const value = st === 1 ? up : st === 2 ? down : st === 3 ? (up + down) / 2 : 0
    return {
      key: k, result: w.result, start: Number(m.start_ts), end: Number(m.end_ts),
      up, down, cost: ledger.costs[k] ?? 0,
      beat: m.beat_ts !== 0n ? ppm(m.beat_ppm) : null, final: st !== 0 ? ppm(m.final_ppm) : null,
      outcome: st === 1 ? 'up' : st === 2 ? 'down' : st === 3 ? 'void' : null,
      paid: ledger.paid[k] ?? (settled ? value : null),
    }
  }).sort((x, y) => y.start - x.start)
  return a
}

export const keyOf = (w: Pick<SwingWindow, 'result' | 'addrs'>) => `${w.result}:${w.addrs.start}`

/** The Perps book as the screens draw it: resting orders and the house's spline. */
export function chainBook(cg: ChainGame | null, r: Result, house: Address | null): Book {
  const s = cg?.sides.find((x) => x.addrs.result === r)
  const live = s?.feed?.status === 0 && !!s.market
  const bids = s?.levels.bids ?? [], asks = s?.levels.asks ?? []
  const mid = bids[0] && asks[0] ? (bids[0].price + asks[0].price) / 2 : s?.feed ? ppm(s.feed.price_ppm) : 0
  const sp = s?.splines?.splines.find((x) => x.active === 1 && (!house || x.owner === house))
  const cap = sp ? contracts(sp.max_long_lots) : 0
  const held = sp ? contracts(s!.owners.get(sp.owner) ?? 0n) : 0
  return { bids: live ? bids : [], asks: live ? asks : [], mid, spread: asks[0] && bids[0] ? asks[0].price - bids[0].price : 0, paused: !live, cap, u: cap ? Math.max(-1, Math.min(1, held / cap)) : 0 }
}

export const windowOf = (cg: ChainGame | null, w: Window) => cg?.windows.find((x) => x.result === w.result && x.addrs.start === w.start) ?? null

/** A Swing window's prices from its on-chain book: Up at the book's prices, Down at 100 minus them. */
export function chainQuote(cg: ChainGame | null, ctx: Ctx, w: Window, sigma: number): Quote {
  const win = windowOf(cg, w)
  const side = cg?.sides.find((x) => x.addrs.result === w.result)
  const m = win?.market
  const beat = m && m.beat_ts !== 0n ? ppm(m.beat_ppm) : null
  const drift = m && m.beat_ts !== 0n ? m.drift_ppm / UNITS.ppm : null
  const live = side?.feed ? ppm(side.feed.twap_ppm) : null
  // Fair chance of Up against the price to beat on chain (before it is set, the simulation's).
  const fair = beat !== null
    ? houseSwing(live, beat, sigma, Math.max(0, w.end - Math.max(ctx.fs.now, w.start)), ctx.fs.windowS, 0, drift ?? 0).fair
    : simQuote(ctx, w, sigma, null).fair
  const bid = win?.book?.bids[0], ask = win?.book?.asks[0]
  const up = { bid: bid ? bid.price / 100 : 0, ask: ask ? ask.price / 100 : 1 }
  const now = ctx.fs.now
  const reason = !cg ? 'Reading this window from devnet' : !m ? 'This window isn’t open on devnet yet: the bot opens each one before it starts'
    : m.status !== 0 || now >= w.end ? 'This window has ended'
      : side?.feed?.status === 2 ? 'The game is over: no more trading in this window'
      : side?.feed?.status !== 0 ? 'The Feed is halted'
        : !bid && !ask ? 'No quotes in this window yet' : null
  return {
    fair, beat, drift, live, up, down: { bid: Math.round((1 - up.ask) * 100) / 100, ask: Math.round((1 - up.bid) * 100) / 100 },
    paused: reason !== null, reason, depth: Number(ask?.lots ?? bid?.lots ?? 0n),
  }
}

export const traderOf = (cg: ChainGame | null): TraderAcct | null => cg?.holder?.cross.acct ?? null
