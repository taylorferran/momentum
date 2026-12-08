// When a game takes new Swing windows: from kickoff until late in the game, with a
// pause at half-time (the line can't move with no play, so a window would only tie).
// The bot asks this before it opens each window, and the Swing page asks it to say
// why there is no window to buy. A window already open runs to its end and pays out
// whatever this says; only new ones stop.
//
// Late is the last 5 minutes of the 4th quarter or overtime in the NFL, the 85th
// minute on in soccer. Where no source gives the clock, the time since kickoff
// stands in for it. Client-safe.

import type { Game } from './types'

export type SwingPhase = 'before' | 'open' | 'break' | 'late' | 'over'

/** Soccer: no new window from this minute. */
const SOCCER_LAST_MIN = 85
/** NFL: none once the 4th quarter's clock is under this many seconds. */
const NFL_LAST_S = 5 * 60
/** Without a clock: no new window this long after kickoff. */
const FALLBACK_MIN: Partial<Record<Game['league'], number>> = { epl: 105, nfl: 175 }

/**
 * The phase at `atMs` (default now). `leadMin` opens windows that long before kickoff
 * (0 by default: the first window starts at kickoff).
 */
export function swingPhase(g: Game, atMs = Date.now(), leadMin = 0): SwingPhase {
  if (g.status === 'final') return 'over'
  const kick = Date.parse(g.startsAt)
  if (g.status === 'scheduled') return Number.isFinite(kick) && atMs >= kick - leadMin * 60_000 ? 'open' : 'before'
  const period = g.score?.period ?? ''
  const clock = g.score?.clock ?? ''
  if (/half|^HT$/i.test(period) || /^HT$/i.test(clock)) return 'break'
  if (g.league === 'epl') {
    const min = /^(\d+)/.exec(clock.trim())
    if (min) return Number(min[1]) >= SOCCER_LAST_MIN ? 'late' : 'open'
  } else if (g.league === 'nfl') {
    if (/OT/i.test(period)) return 'late'
    const mmss = /^(\d+):(\d{2})/.exec(clock.trim())
    if (/4/.test(period) && mmss) return Number(mmss[1]) * 60 + Number(mmss[2]) < NFL_LAST_S ? 'late' : 'open'
    if (period && mmss) return 'open'
  } else {
    return 'open'
  }
  const fallback = FALLBACK_MIN[g.league]
  return fallback && Number.isFinite(kick) && atMs - kick > fallback * 60_000 ? 'late' : 'open'
}

/** What the Swing page says when a game takes no new windows. */
export function swingClosed(phase: SwingPhase, g: Game): { title: string; head: string; detail: string } | null {
  const kick = new Date(g.startsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  switch (phase) {
    case 'before': return { title: `Swing opens at kickoff, ${kick}`, head: 'Not started', detail: 'The first five-minute window starts when the game does.' }
    case 'break': return { title: 'Paused for half-time', head: 'Half-time', detail: 'Windows start again when play does.' }
    case 'late': return { title: 'Swing has closed for this game', head: 'Closed', detail: 'No new windows this late on. Any window still running pays out as normal.' }
    case 'over': return { title: g.league === 'epl' ? 'Full time' : 'Final', head: 'Closed', detail: 'Swing has closed for this game. Every window has paid out or will shortly.' }
    default: return null
  }
}
