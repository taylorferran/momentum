// The scenario ticket: what a win chance becomes if the home side scores next,
// if the away side does, or if nothing happens for ten minutes. Worked out from
// the current prices and the clock alone, as an estimate. Client-safe.

import type { Game } from './types'

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, error under 1.5e-7). */
export function phi(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2)
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2
}

/** Inverse of phi, by bisection: plenty fast for a handful of calls. */
export function phiInv(p: number): number {
  const q = Math.min(1 - 1e-9, Math.max(1e-9, p))
  let lo = -9, hi = 9
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (phi(mid) < q) lo = mid; else hi = mid }
  return (lo + hi) / 2
}

/** Share of the game still to play, 0..1, from the scoreboard; null when the clock can't be read. */
export function timeLeft(g: Game): number | null {
  if (g.status === 'final') return 0
  if (g.status === 'scheduled') return 1
  const s = g.score
  if (!s) return null
  if (g.league === 'epl') {
    if (s.period === 'Half-time') return 0.5
    const m = /(\d+)/.exec(s.clock ?? '')
    if (!m) return null
    return Math.max(2, 93 - Number(m[1])) / 93
  }
  if (g.league === 'nfl') {
    const q = /Q(\d)/.exec(s.period ?? '')
    if (s.period === 'Half-time') return 0.5
    if (s.period === 'OT') return 0.05
    const c = /(\d+):(\d+)/.exec(s.clock ?? '')
    if (!q || !c) return null
    const left = (4 - Number(q[1])) * 15 + Number(c[1]) + Number(c[2]) / 60
    return Math.max(0.5, left) / 60
  }
  return null
}

export interface Prices { home: number; away: number; draw: number }
export interface Case { key: 'home' | 'away' | 'quiet' | 'homeFg' | 'awayFg'; label: string; prices: Prices }

// --- Soccer: two Poisson streams of goals --------------------------------------

function poisson(l: number, kmax = 12): number[] {
  const out: number[] = []
  let p = Math.exp(-l)
  for (let k = 0; k <= kmax; k++) { out.push(p); p *= l / (k + 1) }
  return out
}

/** Home, draw, away chances given the current goal difference and the goals still expected from each side. */
export function soccer(diff: number, lh: number, la: number): Prices {
  const h = poisson(lh), a = poisson(la)
  let home = 0, draw = 0, away = 0
  for (let i = 0; i < h.length; i++) for (let j = 0; j < a.length; j++) {
    const d = diff + i - j, p = h[i]! * a[j]!
    if (d > 0) home += p; else if (d < 0) away += p; else draw += p
  }
  const s = home + draw + away
  return { home: home / s, away: away / s, draw: draw / s }
}

/** The goal rates that reproduce today's home and away prices, by a coarse then fine search. */
export function fitSoccer(diff: number, target: { home: number; away: number }): { lh: number; la: number } {
  const err = (lh: number, la: number) => { const p = soccer(diff, lh, la); return (p.home - target.home) ** 2 + (p.away - target.away) ** 2 }
  let best = { lh: 0.6, la: 0.6, e: Infinity }
  for (let lh = 0.02; lh <= 4; lh += 0.08) for (let la = 0.02; la <= 4; la += 0.08) {
    const e = err(lh, la)
    if (e < best.e) best = { lh, la, e }
  }
  for (let step = 0.04; step > 0.0005; step /= 2) {
    for (const [dh, da] of [[step, 0], [-step, 0], [0, step], [0, -step]] as const) {
      const lh = Math.max(0.001, best.lh + dh), la = Math.max(0.001, best.la + da), e = err(lh, la)
      if (e < best.e) best = { lh, la, e }
    }
  }
  return { lh: best.lh, la: best.la }
}

// --- NFL: a normal final margin, spread shrinking with the time left ------------

/** Points a full NFL game's margin spreads by (one standard deviation). */
export const NFL_SD = 13.5

export function nfl(mu: number, left: number): number {
  const s = Math.max(0.5, NFL_SD * Math.sqrt(Math.max(0.0001, left)))
  return phi(mu / s)
}

/** The scenarios from now, on the given game and current prices (home, away, and draw in soccer). */
export function scenarios(g: Game, now: Prices, quietMinutes = 10): { cases: Case[]; assumed: boolean } | null {
  if (g.status === 'final') return null
  const read = timeLeft(g)
  const left = read ?? 0.5
  const diff = (g.score?.home ?? 0) - (g.score?.away ?? 0)
  if (g.league === 'epl') {
    const { lh, la } = fitSoccer(diff, now)
    const minutes = left * 93
    const after = Math.max(0, minutes - quietMinutes) / Math.max(minutes, 0.01)
    return {
      assumed: read === null,
      cases: [
        { key: 'home', label: `${g.home.short} score next`, prices: soccer(diff + 1, lh, la) },
        { key: 'away', label: `${g.away.short} score next`, prices: soccer(diff - 1, lh, la) },
        { key: 'quiet', label: `No goal for ${quietMinutes} min`, prices: soccer(diff, lh * after, la * after) },
      ],
    }
  }
  const s = NFL_SD * Math.sqrt(Math.max(0.0001, left))
  const mu = s * phiInv(now.home / Math.max(1e-6, now.home + now.away))
  const two = (p: number): Prices => ({ home: p, away: 1 - p, draw: 0 })
  const later = Math.max(0.0001, left - quietMinutes / 60)
  return {
    assumed: read === null,
    cases: [
      { key: 'home', label: `${g.home.short} touchdown`, prices: two(nfl(mu + 7, left)) },
      { key: 'homeFg', label: `${g.home.short} field goal`, prices: two(nfl(mu + 3, left)) },
      { key: 'away', label: `${g.away.short} touchdown`, prices: two(nfl(mu - 7, left)) },
      { key: 'awayFg', label: `${g.away.short} field goal`, prices: two(nfl(mu - 3, left)) },
      { key: 'quiet', label: `No score for ${quietMinutes} min`, prices: two(nfl(mu, later)) },
    ],
  }
}
