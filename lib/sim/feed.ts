// The Feed, worked out in the browser exactly as the oracle will publish it
// (docs/contracts.md §3): the median of the venues' win chance for each result,
// a TWAP, the goal guard, and the plays that event triggers watch. It is a pure
// function of the game's markets, price lines, plays and the time, so a replay
// seek gives the same Feed every time. Client-safe.

import type { FeedEvent, Game, Market, Venue } from '../model/types'
import { valueAt, type Point } from '../model/series'

export type Result = 'home' | 'away' | 'draw'
export type FeedStatus = 'live' | 'halted' | 'final'

export interface Play {
  seq: number
  t: number
  kind: 'home' | 'away' | 'period'
  label: string
  /** home, away after the play */
  score: [number, number]
}

export interface Feed {
  result: Result
  /** "Bills to win", "Draw" */
  label: string
  short: string
  price: number | null
  twap: number | null
  spread: number | null
  venues: { venue: Venue; price: number }[]
  status: FeedStatus
  reason: string | null
  /** 0 or 1 once the game is over. */
  final: 0 | 1 | null
  /** The median over time, newest last. */
  line: Point[]
}

export interface FeedSet {
  feeds: Feed[]
  plays: Play[]
  /** play_seq now: event triggers store it when placed and fire on later plays only. */
  playSeq: number
  now: number
  /** Seconds the TWAP averages over, and a Swing window lasts. */
  twapS: number
  windowS: number
}

/** Venues within this many dollars count as agreeing. */
export const AGREE = 0.08

/** Timing, live and in a replay (the scripted replay plays a whole game in a few minutes). */
export const TIMING = {
  live: { twapS: 60, windowS: 300, guardS: 10, maxAgeS: 1800, lineS: 3600 },
  replay: { twapS: 4, windowS: 20, guardS: 3, maxAgeS: 600, lineS: 600 },
} as const

export const results = (g: Game): Result[] => (g.league === 'epl' ? ['home', 'draw', 'away'] : ['home', 'away'])

export function resultLabel(g: Game, r: Result): { label: string; short: string } {
  if (r === 'draw') return { label: 'Draw', short: 'Draw' }
  return { label: `${g[r].short} to win`, short: g[r].code.toUpperCase() }
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

interface Source { venue: Venue; pts: readonly Point[] | undefined; now: number | null }

function sources(markets: Market[], series: ReadonlyMap<string, Point[]>, r: Result, venues: readonly Venue[]): Source[] {
  const out: Source[] = []
  for (const v of venues) {
    const m = markets.find((x) => x.venue === v && x.kind === 'winner' && x.pick === r && !x.byTeam)
    if (m) out.push({ venue: v, pts: series.get(m.id), now: m.status === 'open' ? m.yesPrice : null })
  }
  return out
}

/** Each venue's price at time t: the line where there is one, else the quote, if t is now. */
function readAt(src: Source[], t: number, now: number, maxAge: number): { venue: Venue; price: number }[] {
  const out: { venue: Venue; price: number }[] = []
  for (const s of src) {
    const fromLine = s.pts?.length ? valueAt(s.pts, t, maxAge) : null
    const p = fromLine ?? (t >= now - 1 ? s.now : null)
    if (p !== null && p > 0 && p < 1) out.push({ venue: s.venue, price: p })
  }
  return out
}

const spreadOf = (xs: { price: number }[]) => (xs.length < 2 ? 0 : Math.max(...xs.map((x) => x.price)) - Math.min(...xs.map((x) => x.price)))

/** Scoring plays and period ends, in order, numbered as play_seq. */
export function playsOf(g: Game, events: FeedEvent[]): Play[] {
  const out: Play[] = []
  let last: [number, number] = [0, 0]
  const list = [...events].filter((e) => e.kind === 'score' || (e.kind === 'status' && /end|half/i.test(e.title)))
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  for (const e of list) {
    const t = Date.parse(e.at) / 1000
    if (e.kind === 'score' && e.score) {
      const score: [number, number] = [e.score[1], e.score[0]]
      const kind = score[0] > last[0] ? 'home' : score[1] > last[1] ? 'away' : null
      last = score
      if (kind) out.push({ seq: out.length + 1, t, kind, label: e.title, score })
    } else if (e.kind === 'status') {
      out.push({ seq: out.length + 1, t, kind: 'period', label: e.title, score: last })
    }
  }
  void g
  return out
}

/** The Feed for every result of a game at time `now`. */
export function feeds(g: Game, markets: Market[], series: ReadonlyMap<string, Point[]>, events: FeedEvent[], venues: readonly Venue[], now: number, replay: boolean): FeedSet {
  const T = replay ? TIMING.replay : TIMING.live
  const plays = playsOf(g, events).filter((p) => p.t <= now)
  const goals = plays.filter((p) => p.kind !== 'period')
  const homeWon = g.status === 'final' && g.score ? (g.score.home > g.score.away ? 'home' : g.score.home < g.score.away ? 'away' : 'draw') : null

  const out = results(g).map((r): Feed => {
    const src = sources(markets, series, r, venues)
    const at = (t: number) => readAt(src, t, now, T.maxAgeS)
    const priceAt = (t: number) => median(at(t).map((x) => x.price))
    const twapAt = (t: number) => {
      const xs: number[] = []
      for (let s = t - T.twapS; s <= t; s += Math.max(1, T.twapS / 30)) { const p = priceAt(s); if (p !== null) xs.push(p) }
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
    }
    const venuesNow = at(now)
    const price = median(venuesNow.map((x) => x.price))
    const spread = venuesNow.length ? spreadOf(venuesNow) : null
    const line: Point[] = []
    const step = Math.max(1, Math.round(T.lineS / 240))
    for (let t = Math.floor((now - T.lineS) / step) * step; t <= now; t += step) {
      const p = priceAt(t)
      if (p !== null) line.push([t, p])
    }
    if (price !== null && line.at(-1)?.[0] !== now) line.push([now, price])

    let status: FeedStatus = 'live', reason: string | null = null
    if (homeWon) { status = 'final'; reason = 'Full time' }
    else if (!venuesNow.length) { status = 'halted'; reason = 'No venue is quoting this result' }
    else {
      const goal = goals.at(-1)
      if (goal && now - goal.t < 300) {
        // Goal guard: halted from the play until the venues have agreed for guardS seconds in a row.
        let resumed: number | null = null, run = 0
        for (let t = Math.ceil(goal.t); t <= now; t++) {
          const v = at(t)
          run = v.length && spreadOf(v) <= AGREE && t - goal.t >= T.guardS ? run + 1 : 0
          if (run >= T.guardS) { resumed = t; break }
        }
        if (resumed === null) { status = 'halted'; reason = `Goal guard: waiting for the venues to agree after “${goal.label}”` }
      }
      if (status === 'live' && spread !== null && spread > AGREE) { status = 'halted'; reason = `The venues are ${Math.round(spread * 100)}¢ apart` }
    }
    return {
      result: r, ...resultLabel(g, r), price, twap: twapAt(now), spread, venues: venuesNow, status, reason,
      final: homeWon ? (homeWon === r ? 1 : 0) : null, line,
    }
  })
  return { feeds: out, plays, playSeq: plays.length, now, twapS: T.twapS, windowS: T.windowS }
}

/** The Feed's TWAP for one result at any time, for a Swing window's price to beat and final price. */
export function twapAt(g: Game, markets: Market[], series: ReadonlyMap<string, Point[]>, venues: readonly Venue[], r: Result, t: number, now: number, replay: boolean): number | null {
  const T = replay ? TIMING.replay : TIMING.live
  const src = sources(markets, series, r, venues)
  const xs: number[] = []
  for (let s = t - T.twapS; s <= t; s += Math.max(1, T.twapS / 30)) {
    const p = median(readAt(src, s, now, T.maxAgeS).map((x) => x.price))
    if (p !== null) xs.push(p)
  }
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

/** Per-second volatility of the Feed from its recent line, floored so a quiet spell never quotes certainty. */
export function sigma(line: Point[], lookback = 600): number {
  const end = line.at(-1)?.[0] ?? 0
  const pts = line.filter(([t]) => t >= end - lookback)
  let sum = 0, dt = 0
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i]![1] - pts[i - 1]![1], s = pts[i]![0] - pts[i - 1]![0]
    if (s > 0) { sum += d * d; dt += s }
  }
  return Math.max(0.0015, dt ? Math.sqrt(sum / dt) : 0)
}
