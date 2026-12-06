// Who wins, as each venue prices it. Client-safe.

import type { Game, Market, Odds, Venue } from './types'

/** A venue's winner prices for one game, when it quotes at least one side. */
export function winnerOdds(markets: Iterable<Market>): Odds | null {
  const list = [...markets]
  const at = (pick: 'home' | 'away' | 'draw') =>
    list.find((m) => m.kind === 'winner' && m.pick === pick && m.status === 'open')?.yesPrice ?? null
  const o = { home: at('home'), away: at('away'), draw: at('draw') }
  return o.home === null && o.away === null ? null : o
}

/** Every venue's winner prices for a game, from the slate and any markets already loaded. */
export function oddsOf(g: Game, markets: Iterable<Market>, venues: readonly Venue[]): Partial<Record<Venue, Odds>> {
  const out: Partial<Record<Venue, Odds>> = { ...g.odds }
  const mine = [...markets].filter((m) => m.gameId === g.id && !m.byTeam)
  for (const v of venues) {
    const o = winnerOdds(mine.filter((m) => m.venue === v))
    if (o) out[v] = o
  }
  return out
}

export type Result = 'home' | 'away' | 'draw'

/** The cheapest price for one result across venues, and where it is. */
export function cheapest(odds: Partial<Record<Venue, Odds>>, r: Result, venues: readonly Venue[]): { price: number; venue: Venue } | null {
  let best: { price: number; venue: Venue } | null = null
  for (const v of venues) {
    const p = odds[v]?.[r]
    if (p !== null && p !== undefined && (!best || p < best.price)) best = { price: p, venue: v }
  }
  return best
}

/**
 * The index for one result from the slate: the median of the venues quoting it,
 * as the Feed publishes it (docs/contracts.md §3). With two venues, their mean.
 */
export function indexPrice(odds: Partial<Record<Venue, Odds>>, r: Result, venues: readonly Venue[]): { price: number; venues: Venue[] } | null {
  const q = venues.flatMap((v) => { const p = odds[v]?.[r]; return p !== null && p !== undefined && p > 0 && p < 1 ? [{ v, p }] : [] })
  if (!q.length) return null
  const s = q.map((x) => x.p).sort((a, b) => a - b)
  const m = s.length >> 1
  return { price: s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2, venues: q.map((x) => x.v) }
}

