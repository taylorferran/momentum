// Does a feed entry matter to what this wallet holds? Pure.

import type { FeedEvent, Market, UnifiedPosition } from './types'

export interface Holdings { ids: ReadonlySet<string>; onGame: boolean; any: boolean }

export function holdings(positions: Iterable<UnifiedPosition>): Holdings {
  const ids = new Set<string>()
  let onGame = false, any = false
  for (const p of positions) {
    if (p.status === 'settled') continue
    any = true
    ids.add(p.marketId)
    if (!p.word && p.venue !== 'mentioned') onGame = true
  }
  return { ids, onGame, any }
}

/** A named market must be held; a score, a play or an injury touches any bet on the result. */
export function affects(e: FeedEvent, h: Holdings): boolean {
  if (!h.any) return false
  if (e.marketIds?.length) return e.marketIds.some((id) => h.ids.has(id))
  if (e.kind === 'status') return true
  return h.onGame && (e.kind === 'score' || e.kind === 'play' || e.kind === 'injury')
}

/** Biggest price changes since each market's base price. */
export function movers(markets: Iterable<Market>, min = 0.02): { market: Market; change: number }[] {
  const out: { market: Market; change: number }[] = []
  for (const m of markets) {
    if (!m.base || m.yesPrice === null || m.status === 'resolved' || m.thin) continue
    // One row per bet: the other side of it moves by the same amount (and below).
    if (m.pick === 'under') continue
    // A wide, untraded book jumps about on nothing.
    if (m.venue === 'polymarket' && (m.volume ?? 0) < 500) continue
    const change = m.yesPrice - m.base.price
    if (Math.abs(change) >= min) out.push({ market: m, change })
  }
  out.sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
  const threeWay = out.some((o) => o.market.pick === 'draw')
  const seen = new Set<string>()
  return out.filter(({ market: m }) => {
    if (m.kind !== 'spread' && (m.kind !== 'winner' || threeWay)) return true
    const key = `${m.venue}:${m.kind}:${m.pick === 'away' ? -(m.line ?? 0) : m.line ?? 0}`
    return !seen.has(key) && !!seen.add(key)
  })
}
