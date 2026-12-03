// The odds board: one row per bet (a result, a spread line, a total line), one
// column per venue, each venue's price for it. A bet a venue states the other
// way round ("Bills +3.5" for "Chiefs -3.5", an under for an over) is turned
// around, half lines only, since only they have no push. A World token that
// names a team but not this game is never on the board. Client-safe.

import type { Game, Market, Venue } from './types'
import { VENUES } from './types'

export type BoardKind = 'winner' | 'spread' | 'total'

export interface Cell {
  /** Price of this row's bet at this venue, 0..1. */
  price: number
  market: Market
  /** The side of `market` that is this row's bet. */
  side: 'yes' | 'no'
}

export interface BoardRow {
  key: string
  label: string
  team: 'home' | 'away' | null
  line?: number
  cells: Partial<Record<Venue, Cell>>
  /** Cheapest venue for this bet, when at least two quote it. */
  best: Venue | null
}

export interface Board {
  kind: BoardKind
  venues: Venue[]
  rows: BoardRow[]
}

type Pick = 'home' | 'away' | 'draw' | 'over'

function canonical(m: Market): { key: string; pick: Pick; line?: number; price: number; side: 'yes' | 'no' } | null {
  if (!m.pick || m.yesPrice === null || m.status !== 'open' || m.byTeam) return null
  if (m.kind === 'winner') return m.pick === 'over' || m.pick === 'under' ? null : { key: `winner:${m.pick}`, pick: m.pick, price: m.yesPrice, side: 'yes' }
  if (m.line === undefined) return null
  if (m.kind === 'spread' && (m.pick === 'home' || m.pick === 'away')) {
    // Shown from the favourite's side of the line: the team giving points.
    if (m.line < 0) return { key: `spread:${m.pick}:${m.line}`, pick: m.pick, line: m.line, price: m.yesPrice, side: 'yes' }
    if (Number.isInteger(m.line)) return null
    const other = m.pick === 'home' ? 'away' : 'home'
    return { key: `spread:${other}:${-m.line}`, pick: other, line: -m.line, price: 1 - m.yesPrice, side: 'no' }
  }
  if (m.kind === 'total') {
    if (m.pick === 'over') return { key: `total:${m.line}`, pick: 'over', line: m.line, price: m.yesPrice, side: 'yes' }
    if (m.pick === 'under' && !Number.isInteger(m.line)) return { key: `total:${m.line}`, pick: 'over', line: m.line, price: 1 - m.yesPrice, side: 'no' }
  }
  return null
}

const label = (g: Game, kind: BoardKind, pick: Pick, line?: number) =>
  kind === 'winner' ? (pick === 'draw' ? 'Draw' : g[pick as 'home' | 'away'].name)
    : kind === 'spread' ? `${g[pick as 'home' | 'away'].name} ${line! > 0 ? '+' : ''}${line}`
    : `Over ${line}`

/**
 * Every bet of one kind on this game, across venues. Spreads and totals are
 * ordered by how close to even they are, so the main lines come first.
 */
export function board(g: Game, markets: Iterable<Market>, kind: BoardKind, shown: readonly Venue[] = VENUES): Board {
  const rows = new Map<string, BoardRow>()
  for (const m of markets) {
    if (m.gameId !== g.id || m.kind !== kind || !shown.includes(m.venue)) continue
    const c = canonical(m)
    if (!c) continue
    const row = rows.get(c.key) ?? {
      key: c.key, label: label(g, kind, c.pick, c.line), line: c.line,
      team: c.pick === 'home' || c.pick === 'away' ? c.pick : null, cells: {}, best: null,
    }
    rows.set(c.key, row)
    const had = row.cells[m.venue]
    // The bet quoted as itself beats the other side turned around.
    if (!had || (c.side === 'yes' && had.side === 'no')) row.cells[m.venue] = { price: c.price, market: m, side: c.side }
  }
  const list = [...rows.values()]
  for (const r of list) {
    const quoted = Object.entries(r.cells) as [Venue, Cell][]
    if (quoted.length >= 2) r.best = quoted.reduce((a, b) => (b[1].price < a[1].price ? b : a))[0]
  }
  const venues = shown.filter((v) => list.some((r) => r.cells[v]))
  const mid = (r: BoardRow) => {
    const ps = Object.values(r.cells).map((c) => c!.price)
    return Math.abs(ps.reduce((a, b) => a + b, 0) / ps.length - 0.5)
  }
  const order: Record<string, number> = g.league === 'epl' ? { home: 0, draw: 1, away: 2 } : { away: 0, home: 1 }
  if (kind === 'winner') list.sort((a, b) => (order[a.team ?? 'draw'] ?? 9) - (order[b.team ?? 'draw'] ?? 9))
  else list.sort((a, b) => Object.keys(b.cells).length - Object.keys(a.cells).length || mid(a) - mid(b) || (a.line ?? 0) - (b.line ?? 0))
  return { kind, venues, rows: list }
}
