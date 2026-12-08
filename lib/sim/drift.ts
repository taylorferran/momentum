// The clock's drift: where a Swing window's line would end if nobody scored in it.
//
// A win chance moves unevenly: with no score a leading side's chance creeps up as
// the clock runs down, and a score makes it jump. So "did the line rise?" is
// mostly answered by the clock, not the game: the leader's side would win most
// windows. A window's price to beat is therefore its start plus this drift
// (docs/contracts.md §5, "The clock's drift"), and Up means the line beat the clock.
//
// The model is the scenario ticket's (lib/model/scenario.ts), so the two agree:
// in soccer each side scores at random (Poisson), at rates fitted so the model's
// chances match the venues' prices now; in the NFL the final margin is normal
// around an expected margin fitted to the home price (the prices already allow
// for who has the ball), spreading less as the clock runs. The drift is the
// model's line once the window's game time has run with no score, minus its line
// now. Other leagues get no drift. Client-safe.

import type { Game } from '../model/types'
import { fitSoccer, nfl, phiInv, soccer, NFL_SD } from '../model/scenario'
import type { Play, Result } from './feed'

/** The cap the Swing program puts on a drift (MAX_DRIFT_PPM), on the 0 to 1 line. */
export const MAX_DRIFT = 0.05

/** NFL game seconds per wall-clock second: 60 minutes of clock take about 3 hours 10. */
const NFL_CLOCK_RATE = 3600 / (190 * 60)
/** Soccer stoppage time assumed per half. */
const STOPPAGE = { first: 2, second: 4 }

export interface Probs { home: number; away: number; draw: number }

/** Each result's line (0 to 1) and the share (home plus half the draw). */
export interface Lines extends Probs { share: number }

const lineOf = (p: Probs): Lines => ({ ...p, share: p.home + p.draw / 2 })

// --- The clock -------------------------------------------------------------------

/**
 * Game time left and how much of it `windowS` wall seconds use up, in minutes
 * (soccer) or seconds (NFL). `backS` asks for the game as it stood that many
 * seconds before the scoreboard `g` (a past window): soccer's clock runs with the
 * wall clock but for the half-time break, the NFL's at its usual rate. Null when
 * the league has no model or the game wasn't on.
 */
export function clockLeft(g: Game, windowS: number, atMs = Date.now(), backS = 0): { left: number; used: number } | null {
  if (g.status !== 'live') return null
  const clock = g.score?.clock?.trim() ?? ''
  const period = g.score?.period ?? ''
  const kick = Date.parse(g.startsAt)
  const since = Number.isFinite(kick) ? (atMs - backS * 1000 - kick) / 60_000 : null
  if (g.league === 'epl') {
    // "28'", "45'+2'", "90'+3'"; without one, the time since kickoff less the break.
    const m = /^(\d+)'?(?:\s*\+\s*(\d+))?/.exec(clock)
    const ht = /half|^HT$/i.test(period) || /^HT$/i.test(clock)
    let minute: number, firstHalf: boolean
    if (m && !ht) {
      minute = Number(m[1]) + Number(m[2] ?? 0)
      firstHalf = Number(m[1]) <= 45
      const back = backS / 60
      if (back > 0 && firstHalf) minute -= back
      else if (back > 0) {
        const into = minute - 45
        if (back <= into) minute -= back
        else if (back <= into + 15) return null
        else { minute = 45 + STOPPAGE.first - (back - into - 15); firstHalf = true }
      }
      if (minute < 0) return null
    } else if (since !== null && since >= 0) {
      if (since > 45 + STOPPAGE.first && since < 60 + STOPPAGE.first) return null
      firstHalf = since <= 45 + STOPPAGE.first
      minute = firstHalf ? since : since - 15 - STOPPAGE.first
    } else return null
    const halfEnd = firstHalf ? 45 + STOPPAGE.first : 90 + STOPPAGE.second
    const left = Math.max(0, halfEnd - minute) + (firstHalf ? 45 + STOPPAGE.second : 0)
    // A window that runs into half-time only plays the minutes before it.
    const used = Math.min(windowS / 60, Math.max(0, halfEnd - minute))
    return { left, used }
  }
  if (g.league === 'nfl') {
    if (/OT/i.test(period)) return null
    const q = /(\d)/.exec(period)
    const mmss = /^(\d+):(\d{2})/.exec(clock)
    let left: number
    if (q && mmss) left = Math.min(3600, (4 - Number(q[1])) * 900 + Number(mmss[1]) * 60 + Number(mmss[2]) + backS * NFL_CLOCK_RATE)
    else if (since !== null && since >= 0) left = Math.max(0, 3600 - since * 60 * NFL_CLOCK_RATE)
    else return null
    return { left, used: Math.min(left, windowS * NFL_CLOCK_RATE) }
  }
  return null
}

// --- The drift ---------------------------------------------------------------------

/**
 * Each line's drift over a window of `windowS` wall seconds starting now (or, with
 * `past`, `past.backS` seconds before the scoreboard `g`, when the score was `past.score`): the model's
 * line once that much game time has gone by with no score, minus its line now.
 * `prices` are the venues' prices for each result (any scale; they are made to add
 * up to one). Null where there is no model, no clock or no prices.
 */
export function clockDrift(g: Game, prices: Partial<Probs>, windowS: number, atMs = Date.now(), past?: { backS: number; score: [number, number] }): Lines | null {
  const c = clockLeft(g, windowS, atMs, past?.backS ?? 0)
  if (!c || c.left <= 0) return null
  const lead = past ? past.score[0] - past.score[1] : (g.score?.home ?? 0) - (g.score?.away ?? 0)
  const isSoccer = g.league === 'epl'
  const home = prices.home ?? null, away = prices.away ?? null, draw = isSoccer ? prices.draw ?? null : 0
  if (home === null || away === null || draw === null) return null
  const sum = home + away + draw
  if (!(sum > 0)) return null
  const p: Probs = { home: home / sum, away: away / sum, draw: draw / sum }
  const after = Math.max(0, c.left - c.used) / c.left
  let now: Probs, later: Probs
  if (isSoccer) {
    const { lh, la } = fitSoccer(lead, p)
    now = soccer(lead, lh, la)
    later = soccer(lead, lh * after, la * after)
  } else {
    // left and later as shares of a game; the expected final margin (current margin included) stays put.
    const left = c.left / 3600, rest = Math.max(0.0001, left * after)
    const mu = NFL_SD * Math.sqrt(left) * phiInv(Math.min(0.999, Math.max(0.001, p.home)))
    const two = (h: number): Probs => ({ home: h, away: 1 - h, draw: 0 })
    now = two(nfl(mu, left))
    later = two(nfl(mu, rest))
  }
  const n = lineOf(now), l = lineOf(later)
  const cap = (x: number) => Math.max(-MAX_DRIFT, Math.min(MAX_DRIFT, x))
  return { home: cap(l.home - n.home), away: cap(l.away - n.away), draw: cap(l.draw - n.draw), share: cap(l.share - n.share) }
}

/** The score just after time t, from the Feed's plays (the scoreboard's score if there are none). */
export function scoreAt(g: Game, plays: readonly Play[], t: number): [number, number] {
  if (!plays.length) return [g.score?.home ?? 0, g.score?.away ?? 0]
  let s: [number, number] = [0, 0]
  for (const p of plays) if (p.t <= t) s = p.score
  return s
}

/** One line's drift (0 where there is no model). */
export const driftOf = (d: Lines | null, r: Result): number => (d ? d[r] : 0)
