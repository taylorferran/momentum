// What arming an event trigger costs. "If the home side scores, go long" fills at the
// price before the goal, so it is an option the house writes: worth the chance of that
// score in the time it is armed times how far the score moves the price. The house
// charges that, with a margin, per contract per minute, paid up front for the 15
// minutes a trigger stays armed (`ARM_S` in the Perps program). The bot publishes these
// rates on chain (`set_trigger_rates`); the page and the replay read the same numbers.
// Client-safe.

import type { Game } from '../model/types'
import { fitSoccer, scenarios, timeLeft, type Prices } from '../model/scenario'
import type { Result } from './feed'

/** How long a trigger stays armed once paid for, seconds (the program's ARM_S). */
export const ARM_S = 900
/** The house's margin over the model's fair price: the model is rough, and the house is the one exposed. */
const MARGIN = 1.5
/** Floor and cap in micro-dollars per contract per minute (a u16 on chain; 0 would mean "not armable"). */
const FLOOR = 200
const CAP = 65_535
/** NFL: scoring plays per team per real minute (about 4.5 a team over three hours). */
const NFL_SCORES_PER_MIN = 4.5 / 180

export interface Rates { home: number; away: number }

/**
 * Micro-dollars per contract per minute to arm a trigger on result `r` for a home
 * score and for an away score. Null when the game is over or the prices don't fit.
 */
export function triggerRates(g: Game, now: Prices, r: Result): Rates | null {
  if (r === 'share' || g.status === 'final') return null
  const sc = scenarios(g, now)
  if (!sc) return null
  const jump = (key: string) => {
    const c = sc.cases.find((x) => x.key === key)
    return c ? Math.abs(c.prices[r] - now[r]) : 0
  }
  let perMin: Rates
  let payoff: Rates
  if (g.league === 'epl') {
    const diff = (g.score?.home ?? 0) - (g.score?.away ?? 0)
    const { lh, la } = fitSoccer(diff, now)
    const minutes = Math.max(1, (timeLeft(g) ?? 0.5) * 93)
    perMin = { home: lh / minutes, away: la / minutes }
    payoff = { home: jump('home'), away: jump('away') }
  } else {
    perMin = { home: NFL_SCORES_PER_MIN, away: NFL_SCORES_PER_MIN }
    // About 60% of scoring plays are touchdowns.
    payoff = { home: 0.6 * jump('home') + 0.4 * jump('homeFg'), away: 0.6 * jump('away') + 0.4 * jump('awayFg') }
  }
  const rate = (side: 'home' | 'away') => Math.round(Math.min(CAP, Math.max(FLOOR, perMin[side] * payoff[side] * MARGIN * 1e6)))
  return { home: rate('home'), away: rate('away') }
}

/** The rate a trigger pays: by the side whose score sets it off, the larger of the two for anything else. */
export function rateFor(rates: Rates, trigger: 'home' | 'away' | 'other'): number {
  return trigger === 'home' ? rates.home : trigger === 'away' ? rates.away : Math.max(rates.home, rates.away)
}

/** Dollars to arm `contracts` for the whole ARM_S at `rate` micro-dollars per contract per minute (the program's sum). */
export const premiumOf = (rate: number, contracts: number) => (rate * contracts * (ARM_S / 60)) / 1e6
