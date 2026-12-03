// The same bet on different sources. Only bets a source states exactly (kind,
// side, line) are compared; a World token that could be another night's game isn't.

import type { BookLine, Game, Market, Venue } from './types'
import { VENUES } from './types'

export interface Quote { source: Venue | 'book'; label?: string; price: number; market: Market | null; note?: string }
export interface SameBet { key: string; title: string; quotes: Quote[]; gap: number }

type Pick = NonNullable<Market['pick']>

function title(g: Game, kind: Market['kind'], pick: Pick, line?: number): string {
  if (kind === 'winner') return pick === 'draw' ? 'Draw' : `${g[pick as 'home' | 'away'].short} win`
  if (kind === 'spread') return `${g[pick as 'home' | 'away'].short} ${line! > 0 ? '+' : ''}${line}`
  return `${pick === 'over' ? 'Over' : 'Under'} ${line}`
}

/** One form per bet: an under is the over's other side, an away spread the home's. */
function canonical(m: Market): { key: string; pick: Pick; line?: number; price: number } | null {
  if (!m.pick || m.yesPrice === null || m.status !== 'open') return null
  if (m.kind === 'winner') return { key: `winner:${m.pick}`, pick: m.pick, price: m.yesPrice }
  if (m.line === undefined) return null
  if (m.kind === 'spread') {
    if (m.pick !== 'home' && m.pick !== 'away') return null
    // A half line has no push, so the other side is exactly 1 - p.
    const flip = m.pick === 'away'
    if (flip && Number.isInteger(m.line)) return null
    const line = flip ? -m.line : m.line
    return { key: `spread:home:${line}`, pick: 'home', line, price: flip ? 1 - m.yesPrice : m.yesPrice }
  }
  if (m.kind === 'total') {
    const flip = m.pick === 'under'
    if (flip && Number.isInteger(m.line)) return null
    return { key: `total:over:${m.line}`, pick: 'over', line: m.line, price: flip ? 1 - m.yesPrice : m.yesPrice }
  }
  return null
}

export function sameBets(g: Game, markets: Iterable<Market>, book: BookLine | null): SameBet[] {
  const all = [...markets].filter((m) => m.kind !== 'word' && m.kind !== 'prop')
  // The sportsbook line doesn't move once the game is on.
  if (g.status !== 'scheduled') book = null
  const groups = new Map<string, { kind: Market['kind']; pick: Pick; line?: number; by: Map<Venue, { q: Quote; direct: boolean }> }>()
  for (const m of all) {
    const c = canonical(m)
    if (!c) continue
    const group = groups.get(c.key) ?? { kind: m.kind, pick: c.pick, line: c.line, by: new Map() }
    groups.set(c.key, group)
    const direct = c.pick === m.pick
    const had = group.by.get(m.venue)
    const q: Quote = { source: m.venue, price: c.price, market: m, note: m.byTeam ? 'Matched by team' : m.matched ? `Matched by ${m.matched}` : undefined }
    // The same side quoted directly beats the other side turned around.
    if (!had || (direct && !had.direct)) group.by.set(m.venue, { q, direct })
  }
  // Every same-named World token counts here, priced or not: one of three being
  // the only one that has traded doesn't make it this game's.
  const named = new Map<string, number>()
  for (const m of all) if (m.byTeam) named.set(m.title, (named.get(m.title) ?? 0) + 1)
  const out: SameBet[] = []
  for (const [key, group] of groups) {
    const quotes = VENUES.flatMap((v) => {
      const hit = group.by.get(v)
      if (!hit || (hit.q.market?.byTeam && named.get(hit.q.market.title)! > 1)) return []
      return [hit.q]
    })
    const label = book ? `${book.provider} line` : ''
    if (book) {
      const p = group.kind === 'winner' ? (group.pick === 'home' ? book.home : group.pick === 'away' ? book.away : book.draw)
        : group.kind === 'spread' ? (group.line === book.spread ? book.spreadHome : null)
        : group.line === book.total ? book.over : null
      if (p !== null) quotes.push({ source: 'book', label, price: p, market: null, note: 'Margin removed' })
    }
    if (quotes.length < 2) continue
    const prices = quotes.map((q) => q.price)
    out.push({ key, title: title(g, group.kind, group.pick, group.line), quotes, gap: Math.max(...prices) - Math.min(...prices) })
  }
  const rank = (k: string) => (k.startsWith('winner') ? 0 : k.startsWith('spread') ? 1 : 2)
  return out.sort((a, b) => Number(hasWorld(b)) - Number(hasWorld(a)) || rank(a.key) - rank(b.key) || b.quotes.length - a.quotes.length || a.key.localeCompare(b.key, undefined, { numeric: true }))
}
const hasWorld = (b: SameBet) => b.quotes.some((q) => q.source === 'world')

/** American odds to a probability, the bookmaker's margin still in it. */
export function impliedFromAmerican(odds: number | null | undefined): number | null {
  if (!odds || !Number.isFinite(odds)) return null
  return odds < 0 ? -odds / (-odds + 100) : 100 / (odds + 100)
}

/** Take the margin out by scaling the outcomes to add up to one. Null unless every side is known. */
export function fair(sides: (number | null)[]): (number | null)[] {
  if (sides.some((s) => s === null)) return sides.map(() => null)
  const sum = (sides as number[]).reduce((a, b) => a + b, 0)
  return sum > 0 ? (sides as number[]).map((s) => s / sum) : sides.map(() => null)
}
