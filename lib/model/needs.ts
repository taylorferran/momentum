// What a position needs from here, and what it would be worth if the game ended
// on the current score. Pure. Anything the score can't decide is left out and said so.

import type { Game, Market, UnifiedPosition, WordState } from './types'
import { displayWord } from './format'

export type Standing = 'winning' | 'losing' | 'level' | 'won' | 'lost' | 'unknown'

/** Would YES on this market win on the current score? Null: undecided or not decidable. */
export function yesNow(m: Market, g: Game): boolean | 'push' | null {
  if (m.outcome !== null) return m.outcome
  if (!g.score || g.status === 'scheduled' || !m.pick) return null
  const { home, away } = g.score
  const margin = home - away
  if (m.kind === 'winner') {
    if (m.pick === 'draw') return margin === 0
    if (margin === 0) return g.league === 'epl' ? false : null
    return m.pick === 'home' ? margin > 0 : margin < 0
  }
  if (m.line === undefined) return null
  if (m.kind === 'spread') {
    const d = (m.pick === 'home' ? margin : -margin) + m.line
    return d === 0 ? 'push' : d > 0
  }
  if (m.kind === 'total') {
    const d = home + away - m.line
    return d === 0 ? 'push' : m.pick === 'over' ? d > 0 : d < 0
  }
  return null
}

const pts = (n: number, league: Game['league']) =>
  `${n} ${league === 'nhl' || league === 'epl' ? (n === 1 ? 'goal' : 'goals') : n === 1 ? 'point' : 'points'}`

export interface Need { standing: Standing; text: string }

export function need(p: UnifiedPosition, m: Market | undefined, w: WordState | undefined, g: Game): Need {
  const unknown: Need = { standing: 'unknown', text: 'Depends on more than the score' }
  if (p.status === 'claimable') return { standing: 'won', text: 'Won, ready to collect' }
  if (p.status === 'settled') return { standing: p.valueUsd === 0 ? 'lost' : 'unknown', text: 'Settled' }
  if (p.product === 'most' || p.product === 'free-most') return { standing: 'unknown', text: 'Needs to be the most-said word' }
  if (p.word) {
    const said = w && (w.status === 'locked' || w.status === 'said' || w.status === 'heard')
    const yes = p.side === 'yes'
    if (said) return { standing: yes ? 'winning' : 'losing', text: `“${displayWord(p.word)}” has been said` }
    return { standing: yes ? 'losing' : 'winning', text: yes ? `Needs “${displayWord(p.word)}” said before the end` : `Needs “${displayWord(p.word)}” left unsaid` }
  }
  if (!m) return unknown
  const now = yesNow(m, g)
  const yes = p.side === 'yes'
  const standing: Standing = now === null ? 'level' : now === 'push' ? 'level' : now === yes ? 'winning' : 'losing'
  if (!m.pick) return unknown
  // The bet in the holder's own terms: NO on a side is the other side.
  const team = (s: 'home' | 'away') => g[s].short
  if (m.kind === 'winner') {
    if (m.pick === 'over' || m.pick === 'under') return unknown
    if (m.pick === 'draw') return { standing, text: yes ? 'Needs a draw' : 'Needs a winner' }
    const other = m.pick === 'home' ? 'away' : 'home'
    const mine = yes ? m.pick : other
    if (!yes && g.league === 'epl') return { standing, text: `Needs ${team(m.pick)} not to win` }
    if (!g.score || g.status === 'scheduled') return { standing: 'level', text: `Needs ${team(mine)} to win` }
    const lead = mine === 'home' ? g.score.home - g.score.away : g.score.away - g.score.home
    return { standing, text: lead > 0 ? `${team(mine)} lead by ${lead}` : lead < 0 ? `Needs ${team(mine)} to make up ${pts(-lead, g.league)}` : `Level, needs ${team(mine)} to win` }
  }
  if (m.line === undefined) return unknown
  if (m.kind === 'spread') {
    const side = m.pick === 'home' || m.pick === 'away' ? m.pick : null
    if (!side) return unknown
    const mine = yes ? side : side === 'home' ? 'away' : 'home'
    const line = yes ? m.line : -m.line
    const by = line < 0 ? `win by ${Math.floor(-line) + 1} or more` : `lose by ${Math.ceil(line) - 1} or fewer, or win`
    if (!g.score || g.status === 'scheduled') return { standing: 'level', text: `Needs ${team(mine)} to ${by}` }
    const d = (mine === 'home' ? g.score.home - g.score.away : g.score.away - g.score.home) + line
    return { standing, text: d > 0 ? `Covering by ${d}` : d === 0 ? 'On the line exactly' : `Needs ${pts(Math.floor(-d) + 1, g.league)} more to cover` }
  }
  if (m.kind === 'total') {
    const over = (m.pick === 'over') === yes
    if (!g.score || g.status === 'scheduled') return { standing: 'level', text: `Needs ${over ? 'over' : 'under'} ${m.line}` }
    const sum = g.score.home + g.score.away
    if (over) return { standing, text: sum > m.line ? `Over already, ${sum} scored` : `Needs ${pts(Math.floor(m.line - sum) + 1, g.league)} more, ${sum} so far` }
    return { standing, text: sum > m.line ? `Over already, ${sum} scored` : `Room for ${pts(Math.ceil(m.line - sum) - 1, g.league)} more, ${sum} so far` }
  }
  return unknown
}

/** A winning Mentioned share pays a little under $1: the market's rake comes off. */
const payout = (m: Market | undefined) => 1 - (m?.amm?.rakeBps ?? 0) / 10_000

export interface EndsNow {
  /** Profit across the positions the current score (or words said) decides. */
  pnlUsd: number | null
  decided: number
  /** Positions left out: cost unknown, or not decided by the score. */
  left: number
}

export function endsNow(
  positions: Iterable<UnifiedPosition>, markets: Record<string, Market>, words: Record<string, WordState>, g: Game,
): EndsNow {
  const out: EndsNow = { pnlUsd: null, decided: 0, left: 0 }
  for (const p of positions) {
    if (p.tokens) continue
    const m = markets[p.marketId]
    let wins: boolean | 'push' | null = null
    if (p.status === 'claimable' || p.status === 'settled') wins = null
    else if (p.product === 'most') wins = null
    else if (p.word) {
      const w = words[p.marketId]
      wins = w ? (w.status === 'locked' || w.status === 'said' || w.status === 'heard') === (p.side === 'yes') : null
    } else if (m) {
      const y = yesNow(m, g)
      wins = y === null || y === 'push' ? y : y === (p.side === 'yes')
    }
    if ((p.status === 'claimable' || p.status === 'settled') && p.pnlUsd !== null) {
      out.decided++
      out.pnlUsd = (out.pnlUsd ?? 0) + p.pnlUsd
    } else if (wins === null || wins === 'push' || p.costUsd === null) out.left++
    else {
      out.decided++
      out.pnlUsd = (out.pnlUsd ?? 0) + (wins ? p.contracts * payout(m) : 0) - p.costUsd
    }
  }
  return out
}
