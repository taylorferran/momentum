// SERVER-ONLY. The fast path for goals: every source that can show a live score,
// and the venues' winner prices, polled every couple of seconds for each live game
// someone is watching. The first source to show a new score wins: the score is
// reported at once (no waiting for a second source; a goal taken back can't be
// undone on chain, a risk accepted for speed). A venue's winner price jumping by
// 8 cents or more between two polls is reported too, as the earliest sign that
// something happened (the bot halts the Feed on it).
//
//   ESPN scoreboard     one request per league, every 2 s
//   ESPN play-by-play   the hub's game detail, every 3 s while live (live.ts)
//   Jupiter scores      Polymarket's own scoreboard, every 2 s
//   Kalshi              the game's winner markets, every 2 s (prices)
//   Polymarket CLOB     the winner tokens' midpoints, every 2 s (prices)

import type { Game, LeagueId } from '../model/types'
import * as espn from '../adapters/espn'
import * as jup from '../adapters/jupiter'
import * as kalshi from '../adapters/kalshi'
import { fetchMid } from '../adapters/polymarket'

export type ScoreSource = 'espn-board' | 'espn-plays' | 'jupiter' | 'drill' | 'demo'

export const SOURCE_LABEL: Record<ScoreSource, string> = {
  'espn-board': 'ESPN scoreboard', 'espn-plays': 'ESPN play-by-play', jupiter: 'Jupiter (Polymarket) scores', drill: 'Drill', demo: 'Demo script',
}

export interface ScoreSeen {
  gameId: string
  home: number
  away: number
  /** Which side's number went up (home first if both). */
  side: 'home' | 'away'
  source: ScoreSource
  /** ms since epoch, when this process first saw it. */
  seenAt: number
}

export interface Jump {
  gameId: string
  venue: 'polymarket' | 'kalshi'
  pick: 'home' | 'away' | 'draw'
  from: number
  to: number
  seenAt: number
}

/** What the watcher needs to know about one game, from the hub. */
export interface GoalTarget {
  game: Game
  espn: espn.EspnGame | null
  /** New York date of the game, for ESPN's scoreboard. */
  date: string
  /** Polymarket winner tokens: pick -> token id. */
  tokens: { pick: 'home' | 'away' | 'draw'; token: string }[]
}

const FAST_MS = 2_000
/** A winner price moving this much between two polls is a jump. */
const JUMP = 0.08

export class GoalWatch {
  private best = new Map<string, { home: number; away: number }>()
  private mids = new Map<string, number>()
  private scoreFns = new Set<(s: ScoreSeen) => void>()
  private jumpFns = new Set<(j: Jump) => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  /** Per-source health, for the bot's status. */
  readonly last = new Map<string, { at: number; ok: boolean; ms: number; error?: string }>()

  constructor(private targets: () => GoalTarget[]) {}

  onScore(fn: (s: ScoreSeen) => void) { this.scoreFns.add(fn); return () => { this.scoreFns.delete(fn) } }
  onJump(fn: (j: Jump) => void) { this.jumpFns.add(fn); return () => { this.jumpFns.delete(fn) } }

  /**
   * A score from any source. The first read of a game is its baseline, not a goal; after
   * that, any side going up is reported once, by whichever source showed it first.
   */
  seen(gameId: string, home: number, away: number, source: ScoreSource, at = Date.now()): ScoreSeen | null {
    const was = this.best.get(gameId)
    if (!was) { this.best.set(gameId, { home, away }); return null }
    if (home <= was.home && away <= was.away) return null
    const s: ScoreSeen = { gameId, home: Math.max(home, was.home), away: Math.max(away, was.away), side: home > was.home ? 'home' : 'away', source, seenAt: at }
    this.best.set(gameId, { home: s.home, away: s.away })
    for (const fn of this.scoreFns) fn(s)
    return s
  }

  /** Raise the known score without calling it a goal (the drill, after earlier drills moved the chain's). */
  prime(gameId: string, home: number, away: number) {
    const was = this.best.get(gameId)
    this.best.set(gameId, { home: Math.max(home, was?.home ?? 0), away: Math.max(away, was?.away ?? 0) })
  }

  /** The score as best known, or null before the first read. */
  score(gameId: string) { return this.best.get(gameId) ?? null }

  start() {
    if (this.running) return
    this.running = true
    const loop = async () => {
      const t0 = Date.now()
      try { await this.pass() } catch { /* each source reports its own error */ }
      if (this.running) this.timer = setTimeout(loop, Math.max(250, FAST_MS - (Date.now() - t0)))
    }
    void loop()
  }

  stop() {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
  }

  private async track(id: string, fn: () => Promise<void>) {
    const t = Date.now()
    try {
      await fn()
      this.last.set(id, { at: Date.now(), ok: true, ms: Date.now() - t })
    } catch (e) {
      this.last.set(id, { at: Date.now(), ok: false, ms: Date.now() - t, error: (e as Error).message })
    }
  }

  /** One round over every source, all at once: the slowest doesn't hold up the others. */
  private async pass() {
    const list = this.targets()
    if (!list.length) return
    const jobs: Promise<void>[] = []

    // ESPN's scoreboard: one request per league and date covers every game on it.
    const boards = new Map<string, { league: LeagueId; date: string }>()
    for (const t of list) if (t.espn) boards.set(`${t.game.league}:${t.date}`, { league: t.game.league, date: t.date })
    for (const b of boards.values()) {
      jobs.push(this.track(`espn-board:${b.league}`, async () => {
        const games = await espn.fetchScoreboard(b.league, b.date, 'fast')
        for (const t of list) {
          const e = t.espn && games.find((x) => x.eventId === t.espn!.eventId)
          if (e?.score && e.status === 'live') this.seen(t.game.id, e.score.home, e.score.away, 'espn-board')
        }
      }))
    }

    // Jupiter's scores for every game's events in one request.
    const ids = list.flatMap((t) => t.game.externalIds.jupiterEventIds)
    if (ids.length) {
      jobs.push(this.track('jupiter', async () => {
        const rows = await jup.fetchScores(ids)
        for (const t of list) {
          const s = rows.find((r) => t.game.externalIds.jupiterEventIds.includes(r.eventId))
          if (s?.score && s.status === 'live') this.seen(t.game.id, s.score.home, s.score.away, 'jupiter')
        }
      }))
    }

    // Prices: a sharp move is the earliest sign of a goal, a red card or a penalty.
    for (const t of list) {
      const suffix = t.game.externalIds.kalshiSuffix
      if (suffix) {
        jobs.push(this.track('kalshi', async () => {
          for (const m of await kalshi.fetchWinners(t.game.league, suffix)) {
            const row = kalshi.toMarket(m, t.game)
            if (row.pick === 'home' || row.pick === 'away' || row.pick === 'draw') this.price(t.game.id, 'kalshi', row.pick, row.yesPrice)
          }
        }))
      }
      for (const { pick, token } of t.tokens) {
        jobs.push(this.track('polymarket', async () => this.price(t.game.id, 'polymarket', pick, await fetchMid(token))))
      }
    }
    await Promise.all(jobs)
  }

  private price(gameId: string, venue: Jump['venue'], pick: Jump['pick'], p: number | null) {
    if (p === null || !(p > 0 && p < 1)) return
    const k = `${gameId}:${venue}:${pick}`
    const was = this.mids.get(k)
    this.mids.set(k, p)
    if (was !== undefined && Math.abs(p - was) >= JUMP) {
      const j: Jump = { gameId, venue, pick, from: was, to: p, seenAt: Date.now() }
      for (const fn of this.jumpFns) fn(j)
    }
  }
}
