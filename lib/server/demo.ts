// SERVER-ONLY. The demo market: an NFL game that anyone (a judge, say) can start, make
// either team score, and end, to try Swing, Perps, event triggers and settlement on
// devnet with no real game on.
//
// The bot owns the game (DemoControl, below): it keeps the state in .cache/demo.json,
// serves it on its status port (GET /demo) and takes the buttons (POST /demo/start,
// /demo/score?side=, /demo/end, /demo/new). The app reads that state every second and
// passes the buttons through (/api/demo). Everything shown is a pure function of the
// state and the clock, so the two processes draw the same game:
//   - four quarters of QUARTER_MS with a half-time of HALF_MS, the clock scaled to 15:00;
//   - a few scoring drives of its own at seeded times, each leaning the line its way first;
//   - the home side's win chance from the score and the time left, a swing toward whoever
//     scored that fades over a few minutes, and noise that keeps it moving every few seconds;
//   - a "Polymarket" and a "Kalshi" price around it, which reprice VENUE_LAG_MS after a
//     score, so the scoreboard is first and an event trigger fills at the price before it.
// The Feed, Swing and Perps it trades are the real programs; only the venues are made up.
// Each new game is a new game id (a Feed's score only goes up), and costs the admin rent.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { FeedEvent, Game, GameScore, Market } from '../model/types'
import type { Point } from '../model/series'
import { teamByCode } from '../matching/teams'
import { etDate } from '../matching/match'

export const QUARTER_MS = 10 * 60_000
export const HALF_MS = 3 * 60_000
export const GAME_MS = 4 * QUARTER_MS + HALF_MS
const VENUE_LAG_MS = 3_000
/** A drive of the demo's own leans the line toward its side over this long before the score. */
const DRIVE_MS = 75_000
/**
 * A score swings the line further its way, fading with this time constant: slowly enough that
 * the fade over a 5-minute Swing window (with the clock's own drift) stays inside the 5 points
 * the program lets a window's drift take up, so no window after a score is a sure thing.
 */
const SWING_FADE_MS = 480_000
/** The buttons wait this long after any score, so each goal path runs on its own. */
export const SCORE_GAP_MS = 12_000

/** Away, home. Each new game takes the next pair, so no two games on one day share an id. */
const PAIRS: [string, string][] = [
  ['kc', 'buf'], ['sf', 'gb'], ['det', 'phi'], ['bal', 'cin'], ['lar', 'min'], ['pit', 'cle'], ['hou', 'ind'], ['nyj', 'ne'],
  ['den', 'lv'], ['lac', 'ari'], ['tb', 'no'], ['atl', 'car'], ['chi', 'ten'], ['mia', 'jax'], ['nyg', 'was'],
]

const scoreSchema = z.object({ at: z.number(), side: z.enum(['home', 'away']), points: z.union([z.literal(3), z.literal(7)]), auto: z.boolean() })
export const demoSchema = z.object({
  id: z.string(), pair: z.number().int(), away: z.string(), home: z.string(), seed: z.number().int(),
  createdAt: z.number(), startedAt: z.number().nullable(), endedAt: z.number().nullable(), scores: z.array(scoreSchema),
})
export type DemoScore = z.infer<typeof scoreSchema>
export type Demo = z.infer<typeof demoSchema>

/** A small seeded random number generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** When the game ends: the End button, else four quarters and the half after kickoff. */
export const endOf = (d: Demo) => d.endedAt ?? (d.startedAt === null ? Infinity : d.startedAt + GAME_MS)

/** Every score that counts, in order, with a late home field goal added if it would end level. */
export function scoresOf(d: Demo): (DemoScore & { home: number; away: number })[] {
  const end = endOf(d)
  const list = d.scores.filter((s) => s.at <= end).sort((a, b) => a.at - b.at)
  let h = 0, a = 0
  const out = list.map((s) => {
    if (s.side === 'home') h += s.points; else a += s.points
    return { ...s, home: h, away: a }
  })
  if (Number.isFinite(end) && h === a) out.push({ at: end - 1000, side: 'home', points: 3, auto: true, home: h + 3, away: a })
  return out
}

/** Status, score, period and clock at `t`. */
export function stateAt(d: Demo, t: number): { status: Game['status']; score: GameScore; gameMs: number } {
  const last = [...scoresOf(d)].reverse().find((s) => s.at <= t)
  const base = { home: last?.home ?? 0, away: last?.away ?? 0 }
  const start = d.startedAt
  if (start === null || t < start) return { status: 'scheduled', score: base, gameMs: 0 }
  if (t >= endOf(d)) return { status: 'final', score: base, gameMs: 4 * QUARTER_MS }
  const halfFrom = start + 2 * QUARTER_MS, halfTo = halfFrom + HALF_MS
  if (t >= halfFrom && t < halfTo) return { status: 'live', score: { ...base, period: 'Halftime', clock: 'HT' }, gameMs: 2 * QUARTER_MS }
  const gameMs = t - start - (t >= halfTo ? HALF_MS : 0)
  const q = Math.min(3, Math.floor(gameMs / QUARTER_MS))
  const left = Math.max(0, Math.round(((QUARTER_MS - (gameMs - q * QUARTER_MS)) / QUARTER_MS) * 900))
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
  return { status: 'live', score: { ...base, period: ['1st', '2nd', '3rd', '4th'][q]!, clock }, gameMs }
}

/** Smooth noise in [-1, 1]: seeded values every `step` ms, eased between. */
function noise(seed: number, t: number, step: number) {
  const k = Math.floor(t / step), f = (t - k * step) / step
  const v = (i: number) => rng(seed * 7919 + i)() * 2 - 1
  const e = f * f * (3 - 2 * f)
  return v(k) * (1 - e) + v(k + 1) * e
}

/** Standard normal CDF. */
function phi(x: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const d = 0.3989423 * Math.exp((-x * x) / 2)
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return x > 0 ? 1 - p : p
}

/**
 * The home side's win chance as the venues price it at `t` (they see a score VENUE_LAG_MS late).
 * `known`: only the scores up to that time count (for the clock's drift: no score in the window);
 * `moves`: the drives' lean and the noise, which nobody can price in advance.
 */
function lineAt(d: Demo, t: number, known = Infinity, moves = true): number {
  const priced = t - VENUE_LAG_MS
  const end = endOf(d)
  const scores = scoresOf(d)
  const seen = scores.filter((s) => s.at <= Math.min(priced, known))
  const last = seen.at(-1)
  const lead = (last?.home ?? 0) - (last?.away ?? 0)
  if (priced >= end) return lead > 0 ? 1 : lead < 0 ? 0 : 0.5
  const { status, gameMs } = stateAt(d, priced)
  const left = Math.max(0.03, 1 - gameMs / (4 * QUARTER_MS))
  // Everything on top of the model moves the log-odds, as a real win chance moves: a cent
  // near 50 is a big move, near 95 a small one, and the line never sits flat on a ceiling.
  const base = Math.min(0.995, Math.max(0.005, phi((lead + 2.5 * left) / (13.5 * Math.sqrt(left)))))
  let x = Math.log(base / (1 - base))
  // Each score swings the line further its way, fading back to the model over a few minutes.
  for (const s of seen) {
    const age = priced - s.at
    if (age < 4 * SWING_FADE_MS) x += (s.side === 'home' ? 1 : -1) * (s.points === 7 ? 0.35 : 0.22) * Math.exp(-age / SWING_FADE_MS)
  }
  if (moves) {
    // One of the demo's own drives: the line leans toward the side about to score.
    const next = scores.find((s) => s.at > priced && s.auto)
    if (next && next.at - priced < DRIVE_MS) {
      const lean = 0.3 * (1 - (next.at - priced) / DRIVE_MS) * (next.points === 7 ? 1 : 0.6)
      x += next.side === 'home' ? lean : -lean
    }
    if (status === 'live') x += 0.14 * noise(d.seed, t, 25_000) + 0.07 * noise(d.seed + 1, t, 7_000) + 0.025 * noise(d.seed + 2, t, 2_500)
  }
  return Math.min(0.98, Math.max(0.02, 1 / (1 + Math.exp(-x))))
}

export const homeChance = (d: Demo, t: number): number => lineAt(d, t)

/**
 * The clock's drift for a Swing window on the demo (docs/contracts.md §5): where its line
 * goes from `startMs` over `windowMs` if nobody scores, from the demo's own model (lib/sim/drift.ts
 * assumes a real NFL clock, about 47 wall minutes a quarter; the demo's run in 10). That is the
 * clock running down and the last score's swing fading; no lean, no noise. On the home line
 * (and the share, which is the same in the NFL), capped at 5 points as the program caps it.
 */
export function demoDrift(d: Demo, startMs: number, windowMs: number): number {
  if (d.startedAt === null || startMs < d.startedAt || startMs >= endOf(d)) return 0
  const x = lineAt(d, startMs + windowMs, startMs, false) - lineAt(d, startMs, startMs, false)
  return Math.max(-0.05, Math.min(0.05, x))
}

const round = (p: number) => Math.round(p * 1000) / 1000

/** How often World trades in the demo: its price is the last trade, as on the real World. */
const WORLD_TRADE_MS = 20_000
/** After a score, World's next trade comes this long after the others reprice. */
const WORLD_AFTER_MS = 1_500

/**
 * Each venue's price for the home side at `t`: a little apart, as real venues are. Polymarket and
 * Kalshi quote all the time; World's is the last trade, every 20 s, so it lags a step behind.
 */
export function venuePrices(d: Demo, t: number): { polymarket: number; kalshi: number; world: number; worldAt: number } {
  // Someone trades on World soon after a score too, so the three agree again in seconds, not up to 20.
  const tick = t - ((t + (d.seed % WORLD_TRADE_MS)) % WORLD_TRADE_MS)
  const after = d.scores.reduce((x, s) => { const at = s.at + VENUE_LAG_MS + WORLD_AFTER_MS; return at <= t && at > x ? at : x }, -Infinity)
  const tradeAt = Math.max(tick, after)
  const p = homeChance(d, t), w = homeChance(d, tradeAt)
  const clamp = (x: number) => round(Math.min(0.985, Math.max(0.015, x)))
  return {
    polymarket: p <= 0 || p >= 1 ? p : clamp(p + 0.004 * noise(d.seed + 3, t, 6_000)),
    kalshi: p <= 0 || p >= 1 ? p : clamp(p + 0.005 * noise(d.seed + 4, t, 7_000) + 0.002),
    world: p <= 0 || p >= 1 ? p : clamp(w + 0.006 * noise(d.seed + 5, tradeAt, 9_000) - 0.003),
    worldAt: tradeAt,
  }
}

/** Before it starts, the game is listed as kicking off a day after it was made (it starts when someone presses Start). */
const kickoff = (d: Demo) => d.startedAt ?? d.createdAt + 24 * 3600_000

export function demoGame(d: Demo, t: number): Game {
  const away = teamByCode('nfl', d.away)!, home = teamByCode('nfl', d.home)!
  const s = stateAt(d, t)
  return {
    id: d.id, league: 'nfl', away, home, startsAt: new Date(kickoff(d)).toISOString(), status: s.status,
    ...(s.status === 'scheduled' ? {} : { score: s.score, homeWin: homeChance(d, t) }),
    venues: ['world', 'polymarket', 'kalshi'], demo: true, externalIds: { jupiterEventIds: [] },
  }
}

/** The six winner markets (three venues, two sides) as they stand at `t`. */
export function demoMarkets(d: Demo, t: number): Market[] {
  const g = demoGame(d, t)
  const v = venuePrices(d, t)
  const final = g.status === 'final' && t >= endOf(d) + VENUE_LAG_MS
  const read = new Date(t).toISOString()
  const one = (venue: 'world' | 'polymarket' | 'kalshi', pick: 'home' | 'away'): Market => {
    const yes = pick === 'home' ? v[venue] : round(1 - v[venue])
    const team = pick === 'home' ? g.home : g.away
    return {
      id: `${venue}:demo-${d.id}-${pick === 'home' ? 0 : 1}`, venue, gameId: d.id, kind: 'winner', pick,
      title: venue === 'kalshi' ? `${team.name} win` : team.short, yesPrice: yes, noPrice: round(1 - yes), volume: null,
      status: final ? 'resolved' : 'open', outcome: final ? yes === 1 : null, url: null,
      ...(venue === 'world' ? { priceBasis: 'last-trade' as const, pricedAt: new Date(v.worldAt).toISOString() } : { priceBasis: 'quote' as const, readAt: read }),
    }
  }
  return (['world', 'polymarket', 'kalshi'] as const).flatMap((venue) => [one(venue, 'home'), one(venue, 'away')])
}

/** The price lines from an hour before `t` (at most), every 10 s, for a page opened mid-game. */
export function demoHistory(d: Demo, t: number): Map<string, Point[]> {
  const out = new Map<string, Point[]>()
  const from = Math.max(d.createdAt, t - 3600_000)
  for (let at = from - (from % 10_000); at <= Math.min(t, endOf(d)); at += 10_000) {
    for (const m of demoMarkets(d, at)) {
      if (m.yesPrice === null || m.status !== 'open') continue
      const line = out.get(m.id) ?? []
      line.push([Math.floor(at / 1000), m.yesPrice])
      out.set(m.id, line)
    }
  }
  return out
}

/** The plays so far: each score, and the end of each quarter (the Feed plays both). */
export function demoEvents(d: Demo, t: number): Omit<FeedEvent, 'gameId'>[] {
  const g = demoGame(d, t)
  const out: Omit<FeedEvent, 'gameId'>[] = []
  for (const s of scoresOf(d)) {
    if (s.at > t) break
    const team = s.side === 'home' ? g.home : g.away
    const st = stateAt(d, s.at)
    out.push({
      id: `demo:score:${s.at}`, at: new Date(s.at).toISOString(), kind: 'score', source: 'espn',
      title: `${team.short} ${s.points === 7 ? 'touchdown' : 'field goal'}`,
      detail: `${g.away.short} ${s.away}, ${g.home.short} ${s.home}`, clock: `${st.score.period ?? ''} ${st.score.clock ?? ''}`.trim(),
      score: [s.away, s.home],
    })
  }
  if (d.startedAt !== null) {
    const ends: [number, string][] = [
      [d.startedAt + QUARTER_MS, 'End of the 1st quarter'], [d.startedAt + 2 * QUARTER_MS, 'Halftime'],
      [d.startedAt + 3 * QUARTER_MS + HALF_MS, 'End of the 3rd quarter'],
    ]
    for (const [at, title] of ends) {
      if (at > Math.min(t, endOf(d) - 1)) break
      const sc = stateAt(d, at - 1).score
      out.push({ id: `demo:end:${at}`, at: new Date(at).toISOString(), kind: 'status', source: 'espn', title, score: [sc.away, sc.home] })
    }
  }
  return out
}

// ── The bot's side: the one place the game changes ─────────────────────────

const FILE = path.join(process.cwd(), '.cache', 'demo.json')

export class DemoControl {
  state: Demo | null = null

  constructor() {
    try {
      if (existsSync(FILE)) this.state = demoSchema.parse(JSON.parse(readFileSync(FILE, 'utf8')))
    } catch { this.state = null }
  }

  private save() {
    mkdirSync(path.dirname(FILE), { recursive: true })
    writeFileSync(FILE, JSON.stringify(this.state))
  }

  /**
   * A new game, scheduled until someone presses Start. `taken` says whether a game id already
   * has accounts on chain (an earlier demo), so the next free pair is used.
   */
  async create(taken: (id: string) => Promise<boolean>, now = Date.now()): Promise<Demo> {
    const from = this.state ? this.state.pair + 1 : Math.floor(now / 900_000)
    for (let i = 0; i < PAIRS.length; i++) {
      const pair = (from + i) % PAIRS.length
      const [away, home] = PAIRS[pair]!
      const id = `nfl-${etDate(now)}-${away}-${home}`
      if (id === this.state?.id || await taken(id)) continue
      this.state = { id, pair, away, home, seed: Math.floor(now / 1000) % 1_000_000_007, createdAt: now, startedAt: null, endedAt: null, scores: [] }
      this.save()
      return this.state
    }
    throw new Error('Every demo game for today is used; try again tomorrow')
  }

  /** Kick off now, with a few drives of the demo's own spread over the game. */
  start(now = Date.now()) {
    const d = this.state
    if (!d) throw new Error('No demo game')
    if (d.startedAt !== null) throw new Error('Already started')
    d.startedAt = now
    const r = rng(d.seed)
    for (let q = 0; q < 4; q++) {
      for (let s = 0; s < 2; s++) {
        const roll = r(), when = r(), who = r(), kind = r()
        if (roll > 0.55) continue
        const slot = QUARTER_MS / 2
        const gameMs = q * QUARTER_MS + s * slot + 45_000 + when * (slot - 90_000)
        d.scores.push({ at: now + gameMs + (gameMs >= 2 * QUARTER_MS ? HALF_MS : 0), side: who < 0.5 ? 'home' : 'away', points: kind < 0.6 ? 7 : 3, auto: true })
      }
    }
    this.save()
  }

  /** A touchdown for `side`, now. */
  score(side: 'home' | 'away', now = Date.now()) {
    const d = this.state
    if (!d || d.startedAt === null || now < d.startedAt) throw new Error('Start the game first')
    if (now >= endOf(d)) throw new Error('The game is over')
    if (d.scores.some((s) => s.at <= now && now - s.at < SCORE_GAP_MS)) throw new Error('A score just happened: give it a few seconds')
    // A drive of the demo's own about to land would make two scores at once: it gives way.
    d.scores = d.scores.filter((s) => !(s.auto && s.at > now && s.at - now < SCORE_GAP_MS))
    d.scores.push({ at: now, side, points: 7, auto: false })
    this.save()
  }

  /** Full time now: the Feed settles and every position with it. */
  end(now = Date.now()) {
    const d = this.state
    if (!d || d.startedAt === null) throw new Error('Start the game first')
    if (now >= endOf(d)) throw new Error('The game is over')
    d.endedAt = now
    this.save()
  }
}
