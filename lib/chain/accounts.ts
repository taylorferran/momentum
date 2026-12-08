// Typed views of the programs' accounts, decoded from raw bytes, and the order
// book layout from contracts/crates/book. Client-safe.

import { getAddressDecoder, type Address } from '@solana/kit'
import { CODERS, UNITS } from './programs'
import { le } from './codec'

export interface Sample { publish_ts: bigint; price_ppm: number; twap_ppm: number; play_seq: number; status: number }
export interface FeedAcct {
  game_id: Uint8Array; game_hash: Uint8Array; outcome: number; price_ppm: number; twap_ppm: number; spread_ppm: number; venues: number
  publish_ts: bigint; seq: bigint; status: number; final_ppm: number; score_home: number; score_away: number; period: number
  play_seq: number; last_play: number; history: Sample[]; history_head: number; history_len: number
}
export const FEED_STATUS = ['live', 'halted', 'final'] as const

export interface MarketParams { taker_fee_ppm: number; maker_fee_ppm: number; liq_fee_ppm: number; funding_interest_ppm: number; funding_clamp_ppm: number; funding_cap_hourly_ppm: number }
export interface PerpMarketAcct {
  feed: Address; book: Address; splines: Address; status: number; params: MarketParams; cum_funding: bigint
  last_hourly_rate_ppm: bigint; mark_ppm: number; final_ppm: number; open_positions: number; fees_accrued: bigint
}
export interface PositionAcct { market: Address; lots: bigint; quote: bigint; funding_snapshot: bigint; bid_lots: bigint; ask_lots: bigint; last_mark_ppm: number }
export interface ConditionalAcct {
  id: number; active: boolean; market: Address; trigger: number; trigger_price_ppm: number; param_a: number; param_b: number
  play_seq_at: number; score_home_at: number; score_away_at: number; buy: boolean; lots: bigint; slippage_ppm: number; reduce_only: boolean
}
export interface TraderAcct {
  authority: Address; position_authority: Address; portfolio: number; subaccount: number; collateral: bigint; covered: boolean
  has_spline: boolean; positions: PositionAcct[]; conditionals: ConditionalAcct[]; next_conditional_id: number
}
export interface PerpsConfigAcct { admin: Address; keeper: Address; mint: Address; treasury: Address; vault: Address; backstop: Address; tiers: { max_lots: bigint; max_leverage: number }[]; paused: boolean }
export interface RegionAcct { start: number; end: number; density: bigint; filled: bigint; hidden_take: bigint; lifespan_slots: bigint; created_slot: bigint }
export interface SplineAcct {
  owner: Address; max_long_lots: bigint; max_short_lots: bigint; mid_ticks: number; n_bid: number; n_ask: number; active: number
  /** What arming an event trigger costs: two little-endian u16s, micro-dollars per contract per minute for a home and an away score. */
  trigger_rates: number[]
  bids: RegionAcct[]; asks: RegionAcct[]
}

/** A spline's trigger rates, or null if its owner doesn't arm triggers. */
export function splineRates(s: SplineAcct): { home: number; away: number } | null {
  const b = s.trigger_rates
  const home = (b[0] ?? 0) | ((b[1] ?? 0) << 8), away = (b[2] ?? 0) | ((b[3] ?? 0) << 8)
  return home || away ? { home, away } : null
}
export interface SplinesAcct { market: Address; splines: SplineAcct[] }

export interface SwingMarketAcct {
  kind: number; feed: Address; start_ts: bigint; end_ts: bigint; up_mint: Address; down_mint: Address; vault: Address
  up_escrow: Address; down_escrow: Address; book: Address; beat_ppm: number; beat_ts: bigint; final_ppm: number; final_ts: bigint; status: number
  /** The clock's drift in beat_ppm (0 on windows recorded before it existed). */
  drift_ppm: number
}
export const SWING_STATUS = ['trading', 'up', 'down', 'void'] as const
export interface SwingConfigAcct { admin: Address; keeper: Address; resolver: Address; mint: Address; treasury: Address; fee_rate_bps: number; window_s: number; paused: boolean }
export interface GusdcConfigAcct { admin: Address; mint: Address; faucet_amount: bigint }
export interface SwingBalanceAcct { owner: Address; market: Address; usdc: bigint; up: bigint; down: bigint }

export const decode = {
  feed: (b: Uint8Array | null) => (b ? CODERS.feed.decodeAccount<FeedAcct>('Feed', b) : null),
  perpMarket: (b: Uint8Array | null) => (b ? CODERS.perps.decodeAccount<PerpMarketAcct>('PerpMarket', b) : null),
  trader: (b: Uint8Array | null) => (b ? CODERS.perps.decodeAccount<TraderAcct>('Trader', b) : null),
  perpsConfig: (b: Uint8Array | null) => (b ? CODERS.perps.decodeAccount<PerpsConfigAcct>('PerpsConfig', b) : null),
  splines: (b: Uint8Array | null) => (b ? CODERS.perps.decodeAccount<SplinesAcct>('Splines', b) : null),
  swingMarket: (b: Uint8Array | null) => (b ? CODERS.swing.decodeAccount<SwingMarketAcct>('SwingMarket', b) : null),
  swingConfig: (b: Uint8Array | null) => (b ? CODERS.swing.decodeAccount<SwingConfigAcct>('SwingConfig', b) : null),
  swingBalance: (b: Uint8Array | null) => (b ? CODERS.swing.decodeAccount<SwingBalanceAcct>('SwingBalance', b) : null),
  gusdcConfig: (b: Uint8Array | null) => (b ? CODERS.gusdc.decodeAccount<GusdcConfigAcct>('Config', b) : null),
}

export const EMPTY = '11111111111111111111111111111111'

// --- The order book (crates/book) ------------------------------------------------

export interface BookOrder { owner: Address; id: bigint; lots: bigint; lastValidSlot: bigint; price: number; tag: number }
export interface BookAcct { market: Address; capacity: number; bids: BookOrder[]; asks: BookOrder[]; lastTrade: number }

const HEADER = 72
const ORDER = 64
const MAGIC = 0x3130_4b4f_4f42_4447n // "GDBOOK01" little-endian
const addr = getAddressDecoder()

/** Both sides, best first. Expired orders are left out. */
export function decodeBook(b: Uint8Array | null, slot = 0): BookAcct | null {
  if (!b || b.length < HEADER || le.u64(b, 0) !== MAGIC) return null
  const capacity = le.u32(b, 40), bidCount = le.u32(b, 44), askCount = le.u32(b, 48)
  const read = (base: number, n: number) => {
    const out: BookOrder[] = []
    // Stored worst first: the best order is the last of its count.
    for (let i = n - 1; i >= 0; i--) {
      const o = base + i * ORDER
      const order = { owner: addr.decode(b.subarray(o, o + 32)), id: le.u64(b, o + 32), lots: le.u64(b, o + 40), lastValidSlot: le.u64(b, o + 48), price: le.u32(b, o + 56), tag: le.u32(b, o + 60) }
      if (order.lastValidSlot !== 0n && slot > 0 && BigInt(slot) > order.lastValidSlot) continue
      out.push(order)
    }
    return out
  }
  return { market: addr.decode(b.subarray(8, 40)), capacity, bids: read(HEADER, bidCount), asks: read(HEADER + capacity * ORDER, askCount), lastTrade: le.u32(b, 64) }
}

// --- Perps levels: resting orders and splines together -------------------------------

export interface ChainLevel { price: number; size: number; total: number }

/**
 * A Perps market's depth in dollars and contracts, as the matcher sees it:
 * resting orders plus each live spline's regions, filled from the inside out and
 * clipped to what the spline's owner may still take on.
 */
export function perpsLevels(book: BookAcct | null, splines: SplinesAcct | null, owners: Map<string, bigint>, slot: number): { bids: ChainLevel[]; asks: ChainLevel[]; owners: Set<Address> } {
  const at = { bid: new Map<number, bigint>(), ask: new Map<number, bigint>() }
  const who = new Set<Address>()
  for (const o of book?.bids ?? []) { at.bid.set(o.price, (at.bid.get(o.price) ?? 0n) + o.lots); who.add(o.owner) }
  for (const o of book?.asks ?? []) { at.ask.set(o.price, (at.ask.get(o.price) ?? 0n) + o.lots); who.add(o.owner) }
  for (const s of splines?.splines ?? []) {
    if (s.active !== 1) continue
    who.add(s.owner)
    const held = owners.get(s.owner) ?? 0n
    // A spline buying makes its owner longer: it may buy up to max_long - held, sell up to max_short + held.
    const room = { bid: s.max_long_lots - held, ask: s.max_short_lots + held }
    for (const [side, regions, n] of [['bid', s.bids, s.n_bid], ['ask', s.asks, s.n_ask]] as const) {
      let left = room[side]
      for (const r of regions.slice(0, n)) {
        if (r.density === 0n || (r.lifespan_slots !== 0n && BigInt(slot) > r.created_slot + r.lifespan_slots)) continue
        for (let t = r.start; t < r.end && left > 0n; t++) {
          const used = r.filled - BigInt(t - r.start) * r.density
          const avail = used <= 0n ? r.density : used >= r.density ? 0n : r.density - used
          if (avail <= 0n) continue
          const price = side === 'ask' ? s.mid_ticks + t : s.mid_ticks - t
          if (price < 1 || price > 999) continue
          const take = avail < left ? avail : left
          at[side].set(price, (at[side].get(price) ?? 0n) + take)
          left -= take
        }
      }
    }
  }
  const lay = (m: Map<number, bigint>, desc: boolean) => {
    let total = 0
    return [...m.entries()].sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0])).map(([t, lots]) => {
      const size = Number(lots) / UNITS.lotsPerContract
      total += size
      return { price: (t * UNITS.tick) / UNITS.ppm, size, total }
    })
  }
  return { bids: lay(at.bid, true), asks: lay(at.ask, false), owners: who }
}
