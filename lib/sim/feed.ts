// The Feed, worked out in the browser exactly as the oracle will publish it
// (docs/contracts.md §3): the median of the venues' win chance for each result,
// a TWAP, the goal guard, and the plays that event triggers watch. It is a pure
// function of the game's markets, price lines, plays and the time, so a replay
// seek gives the same Feed every time. Client-safe.
//
// Beside the results sits the share: one number for the whole game, the home
// side's win chance plus half the draw, from 0 to 100. Each venue's own share is
// worked out from its prices scaled to add up to one, and the Feed is the median
// of those. It settles at 1 on a home win, 0.5 on a draw and 0 on an away win.
// Swing trades it; Perps trade the results.

import type { FeedEvent, Game, Market, Venue } from '../model/types'
import { valueAt, type Point } from '../model/series'

/** A result of the game, or `share`: the one number for the whole game (above). */
export type Result = 'home' | 'away' | 'draw' | 'share'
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
  /** "Bills to win", "Draw", and for the share "Chelsea v Liverpool" */
  label: string
  short: string
  /** The share only: the teams its Up (home) and Down (away) back, for saying who gained. */
  teams?: { home: string; away: string }
  price: number | null
  twap: number | null
  spread: number | null
  /** Each venue counted now, with when its price was read (unix s; live only): what the oracle publishes as readings. */
  venues: VenuePrice[]
  status: FeedStatus
  reason: string | null
  /** Once the game is over: 0 or 1 for a result; 0, 0.5 or 1 for the share. */
  final: 0 | 0.5 | 1 | null
  /** The median over time, newest last. */
  line: Point[]
}

export interface FeedSet {
  /** One per result (Perps). */
  feeds: Feed[]
  /** The game's one number (Swing). */
  share: Feed
  plays: Play[]
  /** play_seq now: event triggers store it when placed and fire on later plays only. */
  playSeq: number
  now: number
  /** Seconds the TWAP averages over, and a Swing window lasts. */
  twapS: number
  windowS: number
}

export interface VenuePrice { venue: Venue; price: number; readAt?: number }

/**
 * Live, a price counts only while fresh, the rule the Feed program applies to every
 * publish: an order book (Polymarket, Kalshi) read in the last 20 s, World's last trade
 * in the last 60 s. Fewer than two fresh order books halts the Feed.
 */
export const FRESH_S = { book: 20, trade: 60 } as const
const freshFor = (v: Venue) => (v === 'world' ? FRESH_S.trade : FRESH_S.book)

/** Venues within this many dollars count as agreeing. */
export const AGREE = 0.08

/** Timing, live and in a replay (the scripted replay plays a whole game in a few minutes). */
export const TIMING = {
  live: { twapS: 60, windowS: 300, guardS: 10, maxAgeS: 1800, lineS: 3600 },
  replay: { twapS: 4, windowS: 20, guardS: 3, maxAgeS: 600, lineS: 600 },
} as const

/** The results Perps trade (the share is apart: see `feeds`). */
export const results = (g: Game): Result[] => (g.league === 'epl' ? ['home', 'draw', 'away'] : ['home', 'away'])

export function resultLabel(g: Game, r: Result): { label: string; short: string } {
  if (r === 'draw') return { label: 'Draw', short: 'Draw' }
  if (r === 'share') return { label: g.league === 'epl' ? `${g.home.short} v ${g.away.short}` : `${g.away.short} at ${g.home.short}`, short: g.home.code.toUpperCase() }
  return { label: `${g[r].short} to win`, short: g[r].code.toUpperCase() }
}

/**
 * One venue's share: the home side's win chance plus half the draw, with its prices
 * scaled to add up to one (a venue's prices add up to a little over 100¢). Null
 * unless the venue prices every result.
 */
export function shareOf(p: { home?: number; away?: number; draw?: number }, soccer: boolean): number | null {
  const { home, away, draw } = p
  if (home === undefined || away === undefined || (soccer && draw === undefined)) return null
  const d = soccer ? draw! : 0
  const sum = home + away + d
  return sum > 0 ? (home + d / 2) / sum : null
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

interface Source { venue: Venue; pts: readonly Point[] | undefined; now: number | null; readAt: number | null }

function sources(markets: Market[], series: ReadonlyMap<string, Point[]>, r: Result, venues: readonly Venue[]): Source[] {
  const out: Source[] = []
  for (const v of venues) {
    const m = markets.find((x) => x.venue === v && x.kind === 'winner' && x.pick === r && !x.byTeam)
    if (m) {
      const at = m.venue === 'world' ? m.pricedAt : m.readAt
      out.push({ venue: v, pts: series.get(m.id), now: m.status === 'open' ? m.yesPrice : null, readAt: at ? Date.parse(at) / 1000 : null })
    }
  }
  return out
}

type Reader = (t: number) => VenuePrice[]

/** Each venue's price for `r` at any time: for a result its own price, for the share its share. */
/**
 * `live`: a World price is its last trade, and one more than FRESH_S.trade old at the time read
 * is left out, as the Feed program leaves it out: a stale trade must not hold the median, or
 * keep the goal guard from seeing the order books agree. A replay takes its recorded lines as read.
 */
function reader(g: Game, markets: Market[], series: ReadonlyMap<string, Point[]>, venues: readonly Venue[], r: Result, now: number, maxAge: number, live = false): Reader {
  const ages = (v: Venue) => (live && v === 'world' ? Math.min(maxAge, FRESH_S.trade) : maxAge)
  if (r !== 'share') {
    const src = sources(markets, series, r, venues)
    return (t) => readAt(src, t, now, ages)
  }
  const soccer = g.league === 'epl'
  const parts = results(g).map((x) => ({ r: x as 'home' | 'away' | 'draw', src: sources(markets, series, x, venues) }))
  return (t) => {
    const by = new Map<Venue, { home?: number; away?: number; draw?: number }>()
    const read = new Map<Venue, number>()
    for (const part of parts) for (const v of readAt(part.src, t, now, ages)) {
      by.set(v.venue, { ...by.get(v.venue), [part.r]: v.price })
      // A venue's share is as old as its oldest price.
      if (v.readAt !== undefined) read.set(v.venue, Math.min(read.get(v.venue) ?? Infinity, v.readAt))
    }
    const out: VenuePrice[] = []
    for (const [venue, p] of by) {
      const price = shareOf(p, soccer)
      const at = read.get(venue)
      if (price !== null && price > 0 && price < 1) out.push(at === undefined ? { venue, price } : { venue, price, readAt: at })
    }
    return out
  }
}

/** Each venue's price at time t: the line where there is one, else the quote, if t is now. */
function readAt(src: Source[], t: number, now: number, maxAge: (v: Venue) => number): VenuePrice[] {
  const out: VenuePrice[] = []
  for (const s of src) {
    const fromLine = s.pts?.length ? valueAt(s.pts, t, maxAge(s.venue)) : null
    const p = fromLine ?? (t >= now - 1 && (s.readAt === null || t - s.readAt <= maxAge(s.venue)) ? s.now : null)
    if (p !== null && p > 0 && p < 1) out.push(s.readAt !== null && t >= now - 1 ? { venue: s.venue, price: p, readAt: s.readAt } : { venue: s.venue, price: p })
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
/**
 * `fresh` applies the freshness rule (FRESH_S): on live, off in a replay, whose recorded lines
 * are taken as read, and in tests that build lines with no read times.
 */
export function feeds(g: Game, markets: Market[], series: ReadonlyMap<string, Point[]>, events: FeedEvent[], venues: readonly Venue[], now: number, replay: boolean, fresh = !replay): FeedSet {
  const T = replay ? TIMING.replay : TIMING.live
  const plays = playsOf(g, events).filter((p) => p.t <= now)
  const goals = plays.filter((p) => p.kind !== 'period')
  const homeWon = g.status === 'final' && g.score ? (g.score.home > g.score.away ? 'home' : g.score.home < g.score.away ? 'away' : 'draw') : null

  const build = (r: Result): Feed => {
    const at = reader(g, markets, series, venues, r, now, T.maxAgeS, !replay)
    const priceAt = (t: number) => median(at(t).map((x) => x.price))
    const twapAt = (t: number) => {
      const xs: number[] = []
      for (let s = t - T.twapS; s <= t; s += Math.max(1, T.twapS / 30)) { const p = priceAt(s); if (p !== null) xs.push(p) }
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
    }
    // Live, only fresh prices count now (FRESH_S); a replay's recorded lines are taken as read.
    const venuesNow = !fresh ? at(now) : at(now).filter((v) => v.readAt !== undefined && now - v.readAt <= freshFor(v.venue))
    const books = venuesNow.filter((v) => v.venue !== 'world').length
    const price = median(venuesNow.map((x) => x.price))
    const spread = venuesNow.length ? spreadOf(venuesNow) : null
    const line: Point[] = []
    // Coarse for the hour, fine for the last two windows: a score shows as a clean step when it
    // happens, rather than a ramp to the next coarse point that redraws when that point arrives.
    const step = Math.max(1, Math.round(T.lineS / 240)), fine = Math.max(1, Math.round(step / 5))
    const recent = Math.floor((now - 2 * T.windowS) / step) * step
    for (let t = Math.floor((now - T.lineS) / step) * step; t < recent; t += step) {
      const p = priceAt(t)
      if (p !== null) line.push([t, p])
    }
    for (let t = recent; t <= now; t += fine) {
      const p = priceAt(t)
      if (p !== null) line.push([t, p])
    }
    if (price !== null && line.at(-1)?.[0] !== now) line.push([now, price])

    let status: FeedStatus = 'live', reason: string | null = null
    if (homeWon) { status = 'final'; reason = 'Full time' }
    else if (!venuesNow.length) { status = 'halted'; reason = r === 'share' ? 'No venue is quoting every result' : 'No venue is quoting this result' }
    else if (fresh && books < 2) { status = 'halted'; reason = 'Fewer than two fresh order-book prices (Polymarket and Kalshi)' }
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
    const final = !homeWon ? null : r === 'share' ? (homeWon === 'home' ? 1 : homeWon === 'draw' ? 0.5 : 0) : homeWon === r ? 1 : 0
    const teams = r === 'share' ? { home: g.home.short, away: g.away.short } : undefined
    return { result: r, ...resultLabel(g, r), ...(teams ? { teams } : {}), price, twap: twapAt(now), spread, venues: venuesNow, status, reason, final, line }
  }
  return { feeds: results(g).map(build), share: build('share'), plays, playSeq: plays.length, now, twapS: T.twapS, windowS: T.windowS }
}

/** The Feed's TWAP for one result at any time, for a Swing window's price to beat and final price. */
export function twapAt(g: Game, markets: Market[], series: ReadonlyMap<string, Point[]>, venues: readonly Venue[], r: Result, t: number, now: number, replay: boolean): number | null {
  const T = replay ? TIMING.replay : TIMING.live
  const at = reader(g, markets, series, venues, r, now, T.maxAgeS, !replay)
  const xs: number[] = []
  for (let s = t - T.twapS; s <= t; s += Math.max(1, T.twapS / 30)) {
    const p = median(at(s).map((x) => x.price))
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
