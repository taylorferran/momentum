// The house's quotes (docs/contracts.md §8.3, §8.4): one function for the
// browser preview and the bot, so the book on the page is the book the bot
// will publish. Pure and client-safe.

import { phi } from '../model/scenario'

export const TICK = 0.001

/** Perps house parameters (§8.3). */
export const HOUSE = {
  /** Risk budget per market, dollars: the most one market can lose. */
  budget: 20_000,
  /** How far a full house moves its mid against its own position. */
  skew: 0.02,
  /** Half the spread with the index standing still. */
  h0: 0.002,
  /** Extra half-spread per unit of index move over the last 10 s. */
  k: 0.5,
  /** Regions per side: [from, to) offsets beyond the half spread, and their share of the side's depth. */
  regions: [[0, 0.005, 0.4], [0.005, 0.02, 0.4], [0.02, 0.05, 0.2]] as const,
  /** Quotes expire after this many slots (about 30 s) unless requoted. */
  lifespanSlots: 75,
}

export interface Region {
  /** Offsets from mid in ticks, [start, end). */
  start: number
  end: number
  /** Contracts at each tick. */
  density: number
}

export interface Spline {
  mid: number
  half: number
  /** The most the house may hold either way: max_long_lots and max_short_lots. */
  cap: number
  /** How full the house is, -1..1. */
  u: number
  bids: Region[]
  asks: Region[]
}

/** Q = B / max(I, 1 - I): the position whose worst case at full time is the budget. */
export const capFor = (index: number, budget = HOUSE.budget) => Math.floor(budget / Math.max(index, 1 - index))

/**
 * The house's spline for one market. `house` is the house's own position
 * (positive long); `index10s` is the index ten seconds ago, so the spread
 * widens while the price is moving.
 */
export function perpsSpline(index: number, house: number, index10s: number | null, budget = HOUSE.budget): Spline {
  const cap = capFor(index, budget)
  const u = Math.max(-1, Math.min(1, house / Math.max(cap, 1)))
  const mid = index - HOUSE.skew * u
  const half = HOUSE.h0 + HOUSE.k * Math.abs(index - (index10s ?? index))
  const depth = cap / 4
  const side = (scale: number): Region[] => HOUSE.regions.map(([from, to, share]) => {
    const start = Math.round((half + from) / TICK), end = Math.max(start + 1, Math.round((half + to) / TICK))
    return { start, end, density: Math.floor((depth * share * scale) / (end - start)) }
  })
  // The side that would make the house fuller thins out: a long house buys less.
  return { mid, half, cap, u, bids: side(1 - Math.max(0, u)), asks: side(1 - Math.max(0, -u)) }
}

export interface Level { price: number; size: number; total: number }

/**
 * The spline as price levels, clipped to the program's price bounds and to
 * what the cap still allows: the house can buy up to cap - house and sell up to cap + house.
 */
export function splineLevels(sp: Spline, house: number, lo: number, hi: number): { bids: Level[]; asks: Level[] } {
  const lay = (regions: Region[], dir: 1 | -1, room: number): Level[] => {
    const out: Level[] = []
    let total = 0
    for (const r of regions) {
      for (let t = r.start; t < r.end && total < room; t++) {
        const price = Number((Math.round((sp.mid + dir * t * TICK) / TICK) * TICK).toFixed(4))
        if (price < lo - 1e-9 || price > hi + 1e-9 || r.density <= 0) continue
        const size = Math.min(r.density, room - total)
        total += size
        const last = out.at(-1)
        if (last && Math.abs(last.price - price) < 1e-9) { last.size += size; last.total = total } else out.push({ price, size, total })
      }
    }
    return out
  }
  return { bids: lay(sp.bids, -1, Math.max(0, sp.cap - house)), asks: lay(sp.asks, 1, Math.max(0, sp.cap + house)) }
}

// --- Swing (§8.4) -----------------------------------------------------------------

export const SWING_HOUSE = {
  /** Shares per side at the start of a window. */
  size: 2_000,
  minSize: 20,
  /** Half the spread, and in the last tenth of the window. */
  half: 0.01,
  lateHalf: 0.02,
  /** Fair value moves 1¢ per this many net shares the house holds. */
  skewShares: 500,
}

export interface SwingQuote { fair: number; mid: number; bid: number; ask: number; size: number; quoting: boolean }

/**
 * The house's Up bid and ask for a window. `houseNet` is the house's Down
 * shares minus its Up shares: a house long Down raises its Up prices, so
 * traders are drawn to buy Down from it. `drift` is the clock's drift over the
 * whole window (lib/sim/drift.ts), already in the price to beat: the line is
 * expected to cover the part of it still to come, so that is added to where it is now.
 */
export function swingQuote(x: number | null, beat: number | null, sigma: number, left: number, windowS: number, houseNet: number, drift = 0): SwingQuote {
  let fair = 0.5
  const ahead = x !== null ? x + drift * Math.max(0, Math.min(1, left / windowS)) : null
  if (ahead !== null && beat !== null) fair = left <= 0 ? (ahead >= beat ? 1 : 0) : phi((ahead - beat) / (sigma * Math.sqrt(Math.max(left, 0.25))))
  const mid = Math.min(0.99, Math.max(0.01, fair + 0.01 * (houseNet / SWING_HOUSE.skewShares)))
  const half = left < windowS / 10 ? SWING_HOUSE.lateHalf : SWING_HOUSE.half
  const cl = (p: number) => Math.min(0.99, Math.max(0.01, Math.round(p * 100) / 100))
  return {
    fair, mid, bid: cl(mid - half), ask: cl(mid + half),
    size: Math.max(SWING_HOUSE.minSize, Math.round(SWING_HOUSE.size * Math.min(1, left / windowS))),
    // Stops 5 s before the end of a 5-minute window (the same share of a shorter one).
    quoting: left > windowS * (5 / 300),
  }
}
