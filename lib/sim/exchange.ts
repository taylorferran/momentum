// The Swing and Perps programs, simulated in the browser against the house's
// quotes until the devnet programs are live. Every rule here is the one in
// docs/contracts.md: Polymarket's Up/Down windows and fee, Phoenix's margin,
// tiers, funding, fees, entry price and liquidation, and Momentum's own event
// triggers, goal guard, covered accounts and settlement at full time.
// Pure functions over a plain object, so it saves to localStorage as is. Client-safe.

import { houseBook, walk, type Book } from './book'
import { swingQuote as houseSwing } from './house'
import { valueAt } from '../model/series'
import type { Feed, FeedSet, Play, Result } from './feed'
import { ARM_S } from './premium'

// --- Parameters (docs/contracts.md §5, §6) -------------------------------------

export const SWING_FEE = 0.05
/** A window ending within this of its price to beat is a tie and pays 50¢ a share either side (swing's TIE_PPM). */
export const SWING_TIE = 0.0005

/** How a price window ends: Up above the price to beat, Down below, a tie (paid as void, 50¢ each) within SWING_TIE. */
export function swingCall(beat: number | null, fin: number | null): 'up' | 'down' | 'tie' | 'void' {
  if (beat === null || fin === null) return 'void'
  // In ppm, as the program compares them, so 0.5005 - 0.5 isn't a float hair under the band.
  const d = Math.round(fin * 1e6) - Math.round(beat * 1e6)
  return Math.abs(d) < SWING_TIE * 1e6 ? 'tie' : d > 0 ? 'up' : 'down'
}

/** A decided window that was a tie rather than void for want of a price. */
export const isTie = (h: Pick<Hold, 'outcome' | 'beat' | 'final'>) => h.outcome === 'void' && swingCall(h.beat, h.final) === 'tie'
export const TAKER = 0.00035
export const MAKER = 0.00005
export const LIQ_FEE = 0.01
export const RATIOS = { cancel: 0.73, maintenance: 0.5, backstop: 0.2, highRisk: 0.1 }
/** Funding with mark at index: F = m * clamp(I, -R, R) per 8 hours, paid hourly. */
export const FUNDING_8H = 0.0001
export const FUNDING_PER_S = FUNDING_8H / 8 / 3600
/** Take profit closes within 2% of the mark. The program's default, Phoenix's 0.25%, is narrower
 * than the house's half spread (0.2¢), so it would sell nothing; the app sends 2% with each one. */
export const TP_SLIPPAGE = 0.02
export const SL_SLIPPAGE = 0.1
export const MAX_CROSS = 8
export const FAUCET = 1_000

export function maxLeverage(contracts: number): number {
  const n = Math.abs(contracts)
  return n <= 10_000 ? 5 : n <= 50_000 ? 3 : 2
}

export const swingFee = (shares: number, p: number) => shares * SWING_FEE * p * (1 - p)

// --- State ----------------------------------------------------------------------

/** Who signed: the one-tap session key, Solflare itself, or the keeper (triggers, liquidations, settlement). */
export type Via = 'session' | 'wallet' | 'keeper'

export interface Position {
  result: Result
  /** Contracts; positive long, negative short. */
  size: number
  entry: number
  /** Funding paid (negative) or received so far. */
  funding: number
  tp: number | null
  sl: number | null
  opened: number
}

export interface Isolated extends Position {
  id: string
  collateral: number
  /** Collateral covers the most it can lose: never liquidated (§6.8). */
  covered: boolean
  label: string
}

export interface Order {
  id: string
  result: Result
  side: 'buy' | 'sell'
  price: number
  size: number
  reduceOnly: boolean
  placed: number
  via: Via
}

export type TriggerOn =
  | { kind: 'homeScores' }
  | { kind: 'awayScores' }
  | { kind: 'nextScoreBy'; side: 'home' | 'away' }
  | { kind: 'periodEnds' }
  | { kind: 'scoreIs'; home: number; away: number }

export type TriggerDo = { kind: 'open'; side: 'long' | 'short'; size: number } | { kind: 'close' }

export interface Trigger {
  id: string
  result: Result
  on: TriggerOn
  do: TriggerDo
  slippage: number
  /** play_seq when placed: only later plays fire it. */
  seq: number
  placed: number
  /** Kept for accounts saved before triggers filled at the play; no longer used. */
  waiting: boolean
  via: Via
  /** Event triggers: what arming it cost (dollars, paid to the house up front) and when it lapses (unix s). */
  premium?: number
  until?: number | null
}

/** How long an event trigger stays armed: ARM_S live, scaled down with the replay's short windows. */
export const armS = (fs: Pick<FeedSet, 'windowS'>) => Math.round((ARM_S * fs.windowS) / 300)

export interface Hold {
  key: string
  result: Result
  start: number
  end: number
  up: number
  down: number
  cost: number
  beat: number | null
  final: number | null
  outcome: 'up' | 'down' | 'void' | null
  paid: number | null
}

export interface Fill {
  id: string
  t: number
  product: 'perps' | 'swing'
  result: Result
  what: string
  size: number
  price: number
  fee: number
  pnl: number | null
  via: Via
}

export interface Account {
  v: 1
  cash: number
  faucets: number
  t: number
  cross: Position[]
  isolated: Isolated[]
  orders: Order[]
  triggers: Trigger[]
  swing: Hold[]
  fills: Fill[]
  funding: number
  notes: Note[]
  n: number
}

export interface Note { id: string; t: number; text: string; tone: 'up' | 'down' | 'info' }

export const emptyAccount = (t = 0): Account => ({
  v: 1, cash: 0, faucets: 0, t, cross: [], isolated: [], orders: [], triggers: [], swing: [], fills: [], funding: 0, notes: [], n: 0,
})

// --- What the engine needs to know about the moment -----------------------------

export interface Ctx {
  fs: FeedSet
  /** Swing price to beat or final price: the Feed's TWAP at time t. */
  twap(r: Result, t: number): number | null
  /** The clock's drift over a window starting at t (lib/sim/drift.ts): added to its start to make the price to beat. 0 if absent. */
  drift?(r: Result, t: number): number
}

/** A window's price to beat: the TWAP at its start plus the clock's drift (swing's record_beat). */
export function beatOf(ctx: Ctx, r: Result, start: number): { beat: number | null; drift: number } {
  const at = ctx.twap(r, start)
  const drift = at === null ? 0 : ctx.drift?.(r, start) ?? 0
  return { beat: at === null ? null : Math.min(1, Math.max(0, Math.round((at + drift) * 1e6) / 1e6)), drift }
}

export const feedOf = (fs: FeedSet, r: Result): Feed | undefined => (r === 'share' ? fs.share : fs.feeds.find((f) => f.result === r))
export const markOf = (fs: FeedSet, r: Result): number | null => {
  const f = feedOf(fs, r)
  return f?.final !== null && f?.final !== undefined ? f.final : f?.price ?? null
}

/** The house holds the other side of every trade: with one trader, its position is the opposite of theirs. */
export function housePosition(a: Account | null, r: Result): number {
  if (!a) return 0
  return -(a.cross.filter((p) => p.result === r).reduce((s, p) => s + p.size, 0) + a.isolated.filter((i) => i.result === r).reduce((s, i) => s + i.size, 0))
}

/** The house's spline for a market as a book (docs/contracts.md §8.3), leaning against what the house already holds. */
export function perpsBook(fs: FeedSet, r: Result, a: Account | null, size = 0): Book {
  const f = feedOf(fs, r)
  const idx = f?.price ?? null
  const ago = f?.line.length ? valueAt(f.line, fs.now - 10) : null
  return houseBook(idx, housePosition(a, r), ago, maxLeverage(size), f?.status !== 'live')
}

// --- Margin (Phoenix, §6.4) -----------------------------------------------------

export interface Health {
  /** Effective collateral: cash + unrealised PnL (funding is settled into cash as it accrues). */
  ec: number
  upnl: number
  notional: number
  initial: number
  maintenance: number
  /** 0 Safe ... 5 High risk */
  tier: 0 | 1 | 2 | 3 | 4 | 5
  /** Notional over effective collateral. */
  leverage: number
  /** What can be opened or withdrawn right now. */
  free: number
}

export const TIER_LABEL = ['Safe', 'At risk', 'Cancellable', 'Liquidatable', 'Backstop', 'High risk'] as const

/** Resting risk-increasing orders hold margin as if they filled (limit_order_factor 100%). */
const orderMargin = (a: Account) =>
  a.orders.filter((o) => !o.reduceOnly).reduce((s, o) => s + (o.size * o.price) / maxLeverage(o.size), 0)

export function health(a: Account, fs: FeedSet, extra?: { result: Result; size: number; price: number }): Health {
  let upnl = 0, notional = 0, initial = 0
  const rows = a.cross.map((p) => ({ ...p }))
  if (extra) {
    const p = rows.find((x) => x.result === extra.result)
    if (p) {
      const next = p.size + extra.size
      p.entry = Math.sign(next) === Math.sign(p.size) && Math.abs(next) > Math.abs(p.size) ? (p.entry * Math.abs(p.size) + extra.price * Math.abs(extra.size)) / Math.abs(next) : Math.sign(next) !== Math.sign(p.size) ? extra.price : p.entry
      p.size = next
    } else rows.push({ result: extra.result, size: extra.size, entry: extra.price, funding: 0, tp: null, sl: null, opened: fs.now })
  }
  for (const p of rows) {
    const m = markOf(fs, p.result) ?? p.entry
    upnl += p.size * (m - p.entry)
    const n = Math.abs(p.size) * m
    notional += n
    initial += n / maxLeverage(p.size)
  }
  initial += orderMargin(a)
  const ec = a.cash + upnl
  const maintenance = initial * RATIOS.maintenance
  const tier: Health['tier'] = initial <= 0 || ec >= initial ? 0 : ec > initial * RATIOS.cancel ? 1 : ec > maintenance ? 2
    : ec > initial * RATIOS.backstop ? 3 : ec > initial * RATIOS.highRisk ? 4 : 5
  return { ec, upnl, notional, initial, maintenance, tier, leverage: ec > 0 ? notional / ec : notional ? Infinity : 0, free: Math.max(0, ec - initial) }
}

/**
 * Liquidation price of one cross position, everything else held still (Phoenix's
 * formula): C + U_other + q(P - entry) = M_other + 0.5 * |q| * P / L. Null when it can't be reached in 0..1.
 */
export function liquidationPrice(a: Account, fs: FeedSet, r: Result, override?: Position): number | null {
  const p = override ?? a.cross.find((x) => x.result === r)
  if (!p || !p.size) return null
  let uOther = 0, mOther = 0
  for (const o of a.cross) {
    if (o.result === r) continue
    const m = markOf(fs, o.result) ?? o.entry
    uOther += o.size * (m - o.entry)
    mOther += (Math.abs(o.size) * m / maxLeverage(o.size)) * RATIOS.maintenance
  }
  const q = p.size, L = maxLeverage(q), f = RATIOS.maintenance
  const denom = q - (f * Math.abs(q)) / L
  if (Math.abs(denom) < 1e-12) return null
  const P = (mOther - a.cash - uOther + q * p.entry) / denom
  if (!Number.isFinite(P) || P <= 0 || P >= 1) return null
  return P
}

/** An isolated account's own health: its collateral against its one position. */
export function isoHealth(i: Isolated, fs: FeedSet): { ec: number; maintenance: number; upnl: number } {
  const m = markOf(fs, i.result) ?? i.entry
  const upnl = i.size * (m - i.entry)
  return { ec: i.collateral + upnl, upnl, maintenance: (Math.abs(i.size) * m / maxLeverage(i.size)) * RATIOS.maintenance }
}

/** Covered: collateral pays the worst case (§6.8). */
export const isCovered = (i: Pick<Isolated, 'size' | 'entry' | 'collateral'>) =>
  i.collateral >= (i.size < 0 ? -i.size * (1 - i.entry) : i.size * i.entry) - 1e-6

// --- Helpers ---------------------------------------------------------------------

type Out = { a: Account; ok: boolean; message: string }
const fail = (a: Account, message: string): Out => ({ a, ok: false, message })
const id = (a: Account, p: string) => `${p}${a.n + 1}`
const note = (a: Account, t: number, text: string, tone: Note['tone']): Account =>
  ({ ...a, notes: [{ id: id(a, 'n'), t, text, tone }, ...a.notes].slice(0, 12), n: a.n + 1 })
const log = (a: Account, f: Omit<Fill, 'id'>): Account => ({ ...a, fills: [{ ...f, id: id(a, 'f') }, ...a.fills].slice(0, 200), n: a.n + 1 })
const c = (p: number) => `${(p * 100).toFixed(1)}¢`

/** Apply a fill to a position list, Phoenix's way: entry is averaged when a position grows, kept when it shrinks, reset when it flips. Returns realised PnL. */
function applyFill<T extends Position>(p: T | undefined, size: number, price: number, base: () => T): { next: T | null; realised: number } {
  if (!p) return { next: { ...base(), size, entry: price }, realised: 0 }
  const next = p.size + size
  if (Math.sign(size) === Math.sign(p.size)) {
    return { next: { ...p, size: next, entry: (p.entry * Math.abs(p.size) + price * Math.abs(size)) / Math.abs(next) }, realised: 0 }
  }
  const closed = Math.min(Math.abs(size), Math.abs(p.size)) * Math.sign(p.size)
  const realised = closed * (price - p.entry)
  if (Math.abs(next) < 1e-9) return { next: null, realised }
  if (Math.sign(next) !== Math.sign(p.size)) return { next: { ...p, size: next, entry: price, tp: null, sl: null }, realised }
  return { next: { ...p, size: next }, realised }
}

// --- Account --------------------------------------------------------------------

export function faucet(a: Account, now: number): Out {
  if (a.faucets >= 5) return fail(a, 'That’s the test USDC this account can claim.')
  const b = { ...a, cash: a.cash + FAUCET, faucets: a.faucets + 1 }
  return { a: note(b, now, `Added ${FAUCET.toLocaleString()} test USDC`, 'info'), ok: true, message: 'Added' }
}

// --- Perps ----------------------------------------------------------------------

export interface PerpOrder {
  result: Result
  side: 'buy' | 'sell'
  size: number
  type: 'market' | 'limit'
  price?: number
  reduceOnly?: boolean
  postOnly?: boolean
  /** IOC limit for a market order (worst fill price). */
  limit?: number
  tp?: number | null
  sl?: number | null
  via: Via
  what?: string
}

/** Fill against the house book now. Margin is checked after matching; a risk-increasing order that breaks it is refused. */
export function placePerp(a: Account, fs: FeedSet, o: PerpOrder): Out {
  const f = feedOf(fs, o.result)
  if (!f) return fail(a, 'No market for that result.')
  if (f.status === 'final') return fail(a, 'This market has settled.')
  const held = a.cross.find((p) => p.result === o.result)
  let size = o.size
  if (o.reduceOnly) {
    if (!held || (o.side === 'buy') === held.size > 0) return fail(a, 'Reduce-only: there is nothing to reduce on that side.')
    size = Math.min(size, Math.abs(held.size))
  }
  if (!(size > 0)) return fail(a, 'Enter a size.')
  if (!held && a.cross.length >= MAX_CROSS) return fail(a, `The cross account holds up to ${MAX_CROSS} positions.`)
  const book = perpsBook(fs, o.result, a, (held?.size ?? 0) + size)
  const levels = o.side === 'buy' ? book.asks : book.bids

  if (o.type === 'limit') {
    const price = o.price
    if (price === undefined || !(price > 0 && price < 1)) return fail(a, 'Enter a limit price between 1¢ and 99¢.')
    const crosses = o.side === 'buy' ? (book.asks[0]?.price ?? Infinity) <= price : (book.bids[0]?.price ?? -Infinity) >= price
    if (!crosses || book.paused) {
      const order: Order = { id: id(a, 'o'), result: o.result, side: o.side, price, size, reduceOnly: !!o.reduceOnly, placed: fs.now, via: o.via }
      const b = { ...a, orders: [...a.orders, order], n: a.n + 1 }
      if (!o.reduceOnly && health(b, fs).tier > 0) return fail(a, 'Not enough margin for that order.')
      return { a: note(b, fs.now, `${o.side === 'buy' ? 'Bid' : 'Offer'} ${size.toLocaleString()} ${f.short} at ${c(price)} resting`, 'info'), ok: true, message: 'Order placed' }
    }
    if (o.postOnly) return fail(a, 'Post-only: that price would trade at once.')
  }
  if (book.paused) return fail(a, f.reason ?? 'The book is paused.')

  const limit = o.type === 'limit' ? o.price : o.limit
  const w = walk(levels, size, limit, o.side)
  if (w.filled < 0.01) return fail(a, 'Nothing to fill within your price.')
  const signed = (o.side === 'buy' ? 1 : -1) * w.filled
  const fee = w.notional * TAKER
  const { next, realised } = applyFill(held, signed, w.avg, () => ({ result: o.result, size: 0, entry: 0, funding: 0, tp: null, sl: null, opened: fs.now }))
  let b: Account = { ...a, cash: a.cash - fee + realised, cross: a.cross.filter((p) => p.result !== o.result) }
  if (next) b.cross = [...b.cross, { ...next, tp: o.tp !== undefined ? o.tp : next.tp, sl: o.sl !== undefined ? o.sl : next.sl }]
  const before = health(a, fs), after = health(b, fs)
  const reduces = held && Math.sign(signed) !== Math.sign(held.size) && Math.abs(signed) <= Math.abs(held.size)
  if (!reduces && after.tier > 0 && after.tier >= before.tier) return fail(a, `Not enough margin: this needs ${money(after.initial - after.ec)} more.`)
  const what = o.what ?? `${o.side === 'buy' ? 'Long' : 'Short'} ${f.short}`
  b = log(b, { t: fs.now, product: 'perps', result: o.result, what, size: signed, price: w.avg, fee, pnl: reduces || realised ? realised : null, via: o.via })
  return { a: note(b, fs.now, `${what}: ${Math.abs(signed).toLocaleString()} at ${c(w.avg)}${w.filled < size ? ` (${Math.round((w.filled / size) * 100)}% filled)` : ''}`, 'info'), ok: true, message: 'Filled' }
}

export function closePerp(a: Account, fs: FeedSet, r: Result, via: Via, share = 1): Out {
  const p = a.cross.find((x) => x.result === r)
  if (!p) return fail(a, 'No position.')
  return placePerp(a, fs, { result: r, side: p.size > 0 ? 'sell' : 'buy', size: Math.abs(p.size) * share, type: 'market', reduceOnly: true, via, what: share < 1 ? 'Reduce' : 'Close' })
}

export function cancelOrder(a: Account, oid: string): Account { return { ...a, orders: a.orders.filter((o) => o.id !== oid) } }
export function cancelTrigger(a: Account, tid: string): Account { return { ...a, triggers: a.triggers.filter((o) => o.id !== tid) } }

export function setTpSl(a: Account, r: Result, tp: number | null, sl: number | null): Account {
  return { ...a, cross: a.cross.map((p) => (p.result === r ? { ...p, tp, sl } : p)) }
}

/**
 * Arm an event trigger, as the program does: never while the Feed is halted (a score may
 * already be in), and for a premium paid to the house up front (lib/sim/premium.ts). It
 * stays armed for armS(fs), then lapses.
 */
export function addTrigger(a: Account, fs: FeedSet, t: Omit<Trigger, 'id' | 'seq' | 'placed' | 'waiting' | 'until'>): Out {
  const f = feedOf(fs, t.result)
  if (f?.status === 'final') return fail(a, 'This market has settled.')
  if (f?.status === 'halted') return fail(a, 'Triggers can’t be armed while the market is halted: a score may already be in.')
  if (t.do.kind === 'close' && !a.cross.some((p) => p.result === t.result)) return fail(a, 'No position to close.')
  const premium = t.premium ?? 0
  if (premium > a.cash + 1e-9) return fail(a, `Arming costs ${money(premium)}; the account has ${money(a.cash)}.`)
  const trig: Trigger = { ...t, premium, id: id(a, 't'), seq: fs.playSeq, placed: fs.now, waiting: false, until: fs.now + armS(fs) }
  return { a: { ...a, cash: a.cash - premium, triggers: [...a.triggers, trig], n: a.n + 1 }, ok: true, message: premium ? `Trigger armed for ${money(premium)}` : 'Trigger set' }
}

export function closeIsolated(a: Account, fs: FeedSet, iid: string, via: Via): Out {
  const i = a.isolated.find((x) => x.id === iid)
  if (!i) return fail(a, 'Gone.')
  const book = perpsBook(fs, i.result, a, i.size)
  if (book.paused) return fail(a, feedOf(fs, i.result)?.reason ?? 'The book is paused.')
  const w = walk(i.size > 0 ? book.bids : book.asks, Math.abs(i.size))
  if (w.filled < Math.abs(i.size) - 1e-6) return fail(a, 'Not enough depth to close it all at once.')
  const fee = w.notional * TAKER
  const pnl = i.size * (w.avg - i.entry)
  let b: Account = { ...a, cash: a.cash + i.collateral + pnl - fee, isolated: a.isolated.filter((x) => x.id !== iid) }
  b = log(b, { t: fs.now, product: 'perps', result: i.result, what: `Close ${i.label}`, size: -i.size, price: w.avg, fee, pnl, via })
  return { a: b, ok: true, message: 'Closed' }
}

// --- Swing ----------------------------------------------------------------------

export interface Window { key: string; result: Result; start: number; end: number }

export function windowAt(fs: FeedSet, r: Result, t = fs.now): Window {
  const start = Math.floor(t / fs.windowS) * fs.windowS
  return { key: `${r}:${start}`, result: r, start, end: start + fs.windowS }
}

export interface Quote {
  /** Fair chance of Up. */
  fair: number
  /** The price to beat: the line at the start plus the clock's drift. */
  beat: number | null
  /** The clock's drift in it (null until the price to beat is set). */
  drift: number | null
  /** TWAP now: what the window is being judged on. */
  live: number | null
  up: { bid: number; ask: number }
  down: { bid: number; ask: number }
  paused: boolean
  reason: string | null
  /** Depth the house shows at the top, in shares. */
  depth: number
}

/** The house's Up and Down prices for a window (docs/contracts.md §8.4), leaning against the shares it already holds. */
export function swingQuote(ctx: Ctx, w: Window, sigma: number, a: Account | null = null): Quote {
  const f = feedOf(ctx.fs, w.result)
  const now = ctx.fs.now
  const { beat, drift } = now >= w.start ? beatOf(ctx, w.result, w.start) : { beat: null, drift: 0 }
  const live = ctx.twap(w.result, Math.min(now, w.end))
  const mine = a?.swing.find((h) => h.key === w.key)
  // The house sold this trader their Up as a mint, so it holds the matching Down, and the other way round.
  const hq = houseSwing(live, beat, sigma, Math.max(0, w.end - Math.max(now, w.start)), ctx.fs.windowS, (mine?.up ?? 0) - (mine?.down ?? 0), drift)
  const fair = now >= w.start ? hq.fair : 0.5
  const up = { bid: hq.bid, ask: hq.ask }
  const paused = !f || f.status !== 'live' || now >= w.end || !hq.quoting
  return {
    fair, beat, drift: beat === null ? null : drift, live, up, down: { bid: Math.round((1 - up.ask) * 100) / 100, ask: Math.round((1 - up.bid) * 100) / 100 }, paused,
    reason: now >= w.end ? 'This window has ended' : f?.status !== 'live' ? f?.reason ?? 'Paused' : !hq.quoting ? 'The house stops quoting just before the end' : null,
    depth: hq.size,
  }
}

export function swingBuy(a: Account, ctx: Ctx, w: Window, q: Quote, side: 'up' | 'down', dollars: number, via: Via): Out {
  if (q.paused) return fail(a, q.reason ?? 'Paused.')
  if (!(dollars >= 1)) return fail(a, 'The smallest order is $1.')
  if (dollars > a.cash + 1e-9) return fail(a, 'Not enough in the account.')
  const p = side === 'up' ? q.up.ask : q.down.ask
  const per = p + SWING_FEE * p * (1 - p)
  const shares = Math.min(q.depth, Math.floor((dollars / per) * 100) / 100)
  if (shares < 0.01) return fail(a, 'Too small.')
  const fee = swingFee(shares, p)
  const cost = shares * p + fee
  const had = a.swing.find((h) => h.key === w.key)
  const h: Hold = had ?? { key: w.key, result: w.result, start: w.start, end: w.end, up: 0, down: 0, cost: 0, beat: null, final: null, outcome: null, paid: null }
  const next = { ...h, [side]: h[side] + shares, cost: h.cost + cost }
  let b: Account = { ...a, cash: a.cash - cost, swing: [next, ...a.swing.filter((x) => x.key !== w.key)] }
  b = log(b, { t: ctx.fs.now, product: 'swing', result: w.result, what: `Buy ${side === 'up' ? 'Up' : 'Down'}`, size: shares, price: p, fee, pnl: null, via })
  return { a: b, ok: true, message: `${shares.toLocaleString()} ${side === 'up' ? 'Up' : 'Down'} at ${Math.round(p * 100)}¢` }
}

export function swingSell(a: Account, ctx: Ctx, w: Window, q: Quote, side: 'up' | 'down', shares: number, via: Via): Out {
  if (q.paused) return fail(a, q.reason ?? 'Paused.')
  const h = a.swing.find((x) => x.key === w.key)
  const n = Math.min(shares, h?.[side] ?? 0)
  if (!h || n < 0.01) return fail(a, 'Nothing to sell.')
  const p = side === 'up' ? q.up.bid : q.down.bid
  const fee = swingFee(n, p)
  const got = n * p - fee
  const share = n / (h.up + h.down)
  const pnl = got - h.cost * share
  let b: Account = { ...a, cash: a.cash + got, swing: a.swing.map((x) => (x.key === w.key ? { ...x, [side]: x[side] - n, cost: x.cost * (1 - share) } : x)) }
  b = log(b, { t: ctx.fs.now, product: 'swing', result: w.result, what: `Sell ${side === 'up' ? 'Up' : 'Down'}`, size: -n, price: p, fee, pnl, via })
  return { a: b, ok: true, message: `Sold for ${money(got)}` }
}

// --- The keeper: one step of time ----------------------------------------------

const firesOn = (t: Trigger, p: Play): 'fire' | 'cancel' | null => {
  switch (t.on.kind) {
    case 'homeScores': return p.kind === 'home' ? 'fire' : null
    case 'awayScores': return p.kind === 'away' ? 'fire' : null
    case 'nextScoreBy': return p.kind === 'period' ? null : p.kind === t.on.side ? 'fire' : 'cancel'
    case 'periodEnds': return p.kind === 'period' ? 'fire' : null
    case 'scoreIs': return p.score[0] === t.on.home && p.score[1] === t.on.away ? 'fire' : null
  }
}

export function triggerText(t: Pick<Trigger, 'on' | 'do'>, names: { home: string; away: string }, label: string): string {
  const when = t.on.kind === 'homeScores' ? `${names.home} score` : t.on.kind === 'awayScores' ? `${names.away} score`
    : t.on.kind === 'nextScoreBy' ? `${t.on.side === 'home' ? names.home : names.away} score next`
      : t.on.kind === 'periodEnds' ? 'the period ends' : `it’s ${t.on.home}-${t.on.away}`
  const act = t.do.kind === 'close' ? `close ${label}` : `${t.do.side} ${t.do.size.toLocaleString()} ${label}`
  return `If ${when}, ${act}`
}

/** Advance the account to now: funding, resting orders, TP/SL, event triggers, liquidation, settlement and Swing payouts. */
export function step(a0: Account, ctx: Ctx): Account {
  const fs = ctx.fs
  let a = a0
  const dt = Math.max(0, Math.min(fs.now - a.t, 3600))

  // Funding: longs pay shorts at the base rate while the mark sits on the index.
  if (dt > 0 && (a.cross.length || a.isolated.length)) {
    let paid = 0
    const cross = a.cross.map((p) => {
      const m = markOf(fs, p.result) ?? p.entry
      const f = -p.size * m * FUNDING_PER_S * dt
      paid += f
      return { ...p, funding: p.funding + f }
    })
    const isolated = a.isolated.map((i) => {
      const m = markOf(fs, i.result) ?? i.entry
      const f = -i.size * m * FUNDING_PER_S * dt
      const next = { ...i, funding: i.funding + f, collateral: i.collateral + f }
      return { ...next, covered: isCovered(next) }
    })
    a = { ...a, cash: a.cash + paid, cross, isolated, funding: a.funding + paid }
  }

  // Settlement at full time (§6.8): close at 0 or 1, cancel what rests.
  for (const f of fs.feeds) {
    if (f.final === null) continue
    const r = f.result
    for (const p of a.cross.filter((x) => x.result === r)) {
      const pnl = p.size * (f.final - p.entry)
      a = { ...a, cash: a.cash + pnl, cross: a.cross.filter((x) => x.result !== r) }
      a = log(a, { t: fs.now, product: 'perps', result: r, what: 'Settled at full time', size: -p.size, price: f.final, fee: 0, pnl, via: 'keeper' })
      a = note(a, fs.now, `${f.label} settled at ${f.final ? '$1' : '$0'}: ${money(pnl, true)}`, pnl >= 0 ? 'up' : 'down')
    }
    for (const i of a.isolated.filter((x) => x.result === r)) {
      const pnl = i.size * (f.final - i.entry)
      a = { ...a, cash: a.cash + i.collateral + pnl, isolated: a.isolated.filter((x) => x.id !== i.id) }
      a = log(a, { t: fs.now, product: 'perps', result: r, what: `${i.label} settled`, size: -i.size, price: f.final, fee: 0, pnl, via: 'keeper' })
    }
    if (a.orders.some((o) => o.result === r) || a.triggers.some((t) => t.result === r)) {
      a = { ...a, orders: a.orders.filter((o) => o.result !== r), triggers: a.triggers.filter((t) => t.result !== r) }
    }
  }

  // Resting limit orders fill when the house's quotes cross them (maker fee).
  for (const o of a.orders) {
    const book = perpsBook(fs, o.result, a)
    if (book.paused) continue
    const hit = o.side === 'buy' ? (book.asks[0]?.price ?? Infinity) <= o.price : (book.bids[0]?.price ?? -Infinity) >= o.price
    if (!hit) continue
    const held = a.cross.find((p) => p.result === o.result)
    let size = o.size
    if (o.reduceOnly) {
      if (!held || (o.side === 'buy') === held.size > 0) { a = cancelOrder(a, o.id); continue }
      size = Math.min(size, Math.abs(held.size))
    }
    const signed = (o.side === 'buy' ? 1 : -1) * size
    const fee = size * o.price * MAKER
    const { next, realised } = applyFill(held, signed, o.price, () => ({ result: o.result, size: 0, entry: 0, funding: 0, tp: null, sl: null, opened: fs.now }))
    a = { ...a, cash: a.cash - fee + realised, orders: a.orders.filter((x) => x.id !== o.id), cross: [...a.cross.filter((p) => p.result !== o.result), ...(next ? [next] : [])] }
    a = log(a, { t: fs.now, product: 'perps', result: o.result, what: `Limit ${o.side}`, size: signed, price: o.price, fee, pnl: realised || null, via: o.via })
    a = note(a, fs.now, `Limit ${o.side} filled: ${size.toLocaleString()} at ${c(o.price)}`, 'info')
  }

  // Take profit and stop loss, on the mark (§6.6).
  for (const p of a.cross) {
    const m = markOf(fs, p.result)
    if (m === null || feedOf(fs, p.result)?.status !== 'live') continue
    const long = p.size > 0
    const tp = p.tp !== null && (long ? m >= p.tp : m <= p.tp)
    const sl = !tp && p.sl !== null && (long ? m <= p.sl : m >= p.sl)
    if (!tp && !sl) continue
    const slip = tp ? TP_SLIPPAGE : SL_SLIPPAGE
    const r = placePerp(a, fs, { result: p.result, side: long ? 'sell' : 'buy', size: Math.abs(p.size), type: 'market', reduceOnly: true, limit: long ? m * (1 - slip) : m * (1 + slip), via: 'keeper', what: tp ? 'Take profit' : 'Stop loss' })
    if (r.ok) a = note(r.a, fs.now, `${tp ? 'Take profit' : 'Stop loss'} hit on ${feedOf(fs, p.result)?.short}`, tp ? 'up' : 'down')
  }

  // Event triggers fill the moment their play lands, at the price just before it: on chain the
  // bot sends them in the same transaction as the play, before the venues reprice (§6.6).
  for (const t of a.triggers) {
    let hit: (typeof fs.plays)[number] | null = null
    let cancelled = false
    for (const p of fs.plays.filter((x) => x.seq > t.seq)) {
      const r = firesOn(t, p)
      if (r === 'cancel') { a = cancelTrigger(a, t.id); a = note(a, fs.now, `Trigger cancelled: “${p.label}” came first`, 'info'); cancelled = true; break }
      if (r === 'fire') { hit = p; break }
    }
    if (cancelled) continue
    if (!hit) {
      if (t.until && fs.now > t.until) { a = cancelTrigger(a, t.id); a = note(a, fs.now, `Trigger lapsed: no score in its ${Math.round(armS(fs) / 60) || 1} minutes`, 'info') }
      continue
    }
    const f0 = feedOf(fs, t.result)
    const before = f0 ? [...f0.line].reverse().find(([x]) => x < hit!.t)?.[1] ?? f0.price : null
    if (!f0 || before === null || before === undefined) continue
    const m = before
    // The Feed as it stood before the play: Live, at the old price.
    const at: FeedSet = { ...fs, feeds: fs.feeds.map((x) => (x.result === t.result ? { ...x, status: 'live' as const, price: m } : x)) }
    let r: Out
    if (t.do.kind === 'close') {
      const held = a.cross.find((p) => p.result === t.result)
      if (!held) { a = cancelTrigger(a, t.id); continue }
      r = placePerp(a, at, { result: t.result, side: held.size > 0 ? 'sell' : 'buy', size: Math.abs(held.size), type: 'market', reduceOnly: true, limit: held.size > 0 ? m * (1 - t.slippage) : m * (1 + t.slippage), via: 'keeper', what: 'Trigger: close' })
    } else {
      const buy = t.do.side === 'long'
      r = placePerp(a, at, { result: t.result, side: buy ? 'buy' : 'sell', size: t.do.size, type: 'market', limit: buy ? m * (1 + t.slippage) : m * (1 - t.slippage), via: 'keeper', what: `Trigger: ${t.do.side}` })
    }
    if (r.ok) {
      a = cancelTrigger(r.a, t.id)
      a = note(a, fs.now, `Trigger filled: ${r.message.toLowerCase()} at ${c(m)}`, 'up')
    } else {
      // As on chain: a trigger that fills nothing isn't spent; it waits for the next play.
      a = { ...a, triggers: a.triggers.map((x) => (x.id === t.id ? { ...x, seq: hit!.seq } : x)) }
      a = note(a, fs.now, `Trigger missed at “${hit.label}”: ${r.message} It waits for the next play.`, 'down')
    }
  }

  // Liquidation (§6.8): never while a Feed the account holds is Halted; covered isolated accounts never.
  const halted = a.cross.some((p) => feedOf(fs, p.result)?.status === 'halted')
  if (!halted && a.cross.length) {
    const h = health(a, fs)
    if (h.tier >= 3) {
      for (const p of a.cross) {
        const m = markOf(fs, p.result) ?? p.entry
        const pnl = p.size * (m - p.entry)
        const fee = Math.abs(p.size) * m * LIQ_FEE
        a = { ...a, cash: a.cash + pnl - fee, cross: a.cross.filter((x) => x.result !== p.result) }
        a = log(a, { t: fs.now, product: 'perps', result: p.result, what: h.tier >= 4 ? 'Liquidated (backstop)' : 'Liquidated', size: -p.size, price: m, fee, pnl, via: 'keeper' })
      }
      a = { ...a, orders: a.orders.filter((o) => o.reduceOnly), cash: Math.max(0, a.cash) }
      a = note(a, fs.now, 'Your cross account was liquidated', 'down')
    }
  }
  for (const i of a.isolated) {
    if (i.covered || feedOf(fs, i.result)?.status !== 'live') continue
    const ih = isoHealth(i, fs)
    if (ih.ec >= ih.maintenance) continue
    const m = markOf(fs, i.result) ?? i.entry
    a = { ...a, cash: a.cash + Math.max(0, ih.ec - Math.abs(i.size) * m * LIQ_FEE), isolated: a.isolated.filter((x) => x.id !== i.id) }
    a = log(a, { t: fs.now, product: 'perps', result: i.result, what: `${i.label} liquidated`, size: -i.size, price: m, fee: Math.abs(i.size) * m * LIQ_FEE, pnl: ih.upnl, via: 'keeper' })
  }

  // Swing: record each window's price to beat, then resolve and pay out at the end.
  let swing = a.swing
  for (const h of a.swing) {
    if (h.outcome !== null) continue
    let x = h
    if (x.beat === null && fs.now >= x.start) x = { ...x, beat: beatOf(ctx, x.result, x.start).beat }
    if (fs.now >= x.end + 1) {
      const fin = ctx.twap(x.result, x.end)
      const call = swingCall(x.beat, fin)
      const outcome = call === 'tie' ? 'void' : call
      const paid = outcome === 'void' ? (x.up + x.down) * 0.5 : outcome === 'up' ? x.up : x.down
      x = { ...x, final: fin, outcome, paid }
      a = { ...a, cash: a.cash + paid }
      if (x.up + x.down > 0) {
        a = log(a, { t: fs.now, product: 'swing', result: x.result, what: call === 'tie' ? 'Window tied: 50¢ each' : outcome === 'void' ? 'Window void: 50¢ each' : `Window ended ${outcome === 'up' ? 'Up' : 'Down'}`, size: x.up + x.down, price: outcome === 'void' ? 0.5 : 1, fee: 0, pnl: paid - x.cost, via: 'keeper' })
        const teams = feedOf(fs, x.result)?.teams
        const how = call === 'tie' ? 'level, 50¢ a share back' : outcome === 'void' ? 'void' : teams ? `${outcome === 'up' ? teams.home : teams.away} gained` : outcome === 'up' ? 'Up' : 'Down'
        a = note(a, fs.now, `Swing window ended ${how}: ${money(paid - x.cost, true)}`, paid >= x.cost ? 'up' : 'down')
      }
    }
    if (x !== h) swing = swing.map((y) => (y.key === h.key ? x : y))
  }
  a = { ...a, swing: swing.slice(0, 60), t: fs.now }
  return a
}

export function money(n: number, sign = false): string {
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${n < -0.004 ? '-' : sign && n > 0.004 ? '+' : ''}$${s}`
}
