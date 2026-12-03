// The house's Perps quotes laid out as a book (the quote rules are in house.ts),
// and walking a book to fill an order.

import { perpsSpline, splineLevels, type Level } from './house'

export type { Level }
export interface Book { bids: Level[]; asks: Level[]; mid: number; spread: number; paused: boolean; cap: number; u: number }

/** Perps price bounds: index ± 1/max leverage, never outside 1¢ to 99¢ (docs/contracts.md §6.2). */
export const bounds = (index: number, maxLev = 5) => ({ lo: Math.max(0.01, index - 1 / maxLev), hi: Math.min(0.99, index + 1 / maxLev) })

/** The house's spline as a book (docs/contracts.md §8.3), or an empty one while paused. */
export function houseBook(index: number | null, house: number, index10s: number | null, maxLev: number, paused = false): Book {
  if (index === null || paused) return { bids: [], asks: [], mid: index ?? 0, spread: 0, paused: true, cap: 0, u: 0 }
  const sp = perpsSpline(index, house, index10s)
  const { lo, hi } = bounds(index, maxLev)
  const { bids, asks } = splineLevels(sp, house, lo, hi)
  return { bids, asks, mid: sp.mid, spread: (asks[0]?.price ?? sp.mid) - (bids[0]?.price ?? sp.mid), paused: false, cap: sp.cap, u: sp.u }
}

export interface Walk {
  filled: number
  /** Average fill price. */
  avg: number
  worst: number
  notional: number
}

/** Take `size` from one side of the book, stopping at `limit` (inclusive). */
export function walk(levels: Level[], size: number, limit?: number, dir: 'buy' | 'sell' = 'buy'): Walk {
  let left = size, notional = 0, worst = levels[0]?.price ?? 0
  for (const l of levels) {
    if (left <= 0) break
    if (limit !== undefined && (dir === 'buy' ? l.price > limit + 1e-9 : l.price < limit - 1e-9)) break
    const take = Math.min(left, l.size)
    left -= take
    notional += take * l.price
    worst = l.price
  }
  const filled = size - left
  return { filled, avg: filled ? notional / filled : 0, worst, notional }
}

/** How many contracts a dollar amount buys, walking the book. */
export function sizeFor(levels: Level[], dollars: number, perUnit = (p: number) => p): number {
  let left = dollars, n = 0
  for (const l of levels) {
    const unit = perUnit(l.price)
    if (unit <= 0) continue
    const take = Math.min(l.size, left / unit)
    n += take
    left -= take * unit
    if (left <= 1e-9) break
  }
  return Math.floor(n * 100) / 100
}
