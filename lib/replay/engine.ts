// The replay engine: a fixture plus a position on its timeline. Deterministic:
// the state at time t depends only on the fixture and t. Seeking backwards rebuilds
// from the start. No timers here; the session that owns an engine moves it.

import type { Game, Market, Records, UnifiedPosition } from '../model/types'
import { exposure } from '../model/exposure'
import { SeriesBuf } from '../model/series'
import { GameExtras } from '../server/extras'
import { emptyRecords, VENUES } from '../model/types'
import type { Fixture, FixtureEvent } from './fixture'

const PNL_EVERY_MS = 10_000

interface Holding { id: string; marketId: string; side: 'yes' | 'no'; contracts: number; costUsd: number }

export class ReplayEngine {
  private t = 0
  private cursor = 0
  private games = new Map<string, Game>()
  private markets = new Map<string, Market>()
  private holdings = new Map<string, Holding>()
  private extras = new Map<string, GameExtras>()
  private pnl = new Map<string, SeriesBuf>()
  private pnlAt = 0
  private readonly startMs: number
  /** A rebuilt game brings its own plays; a scripted one only has scores. */
  private readonly hasFeed: boolean

  constructor(readonly fixture: Fixture) {
    this.startMs = Date.parse(fixture.startIso)
    this.hasFeed = fixture.events.some((e) => e.type === 'feed')
    this.reset()
  }

  get time() { return this.t }
  /** The moment in the game's own time. */
  get clock() { return new Date(this.startMs + this.t).toISOString() }
  get duration() { return this.fixture.durationMs }

  private reset() {
    const f = structuredClone(this.fixture)
    this.t = 0
    this.cursor = 0
    this.games = new Map(f.games.map((g) => [g.id, g as Game]))
    this.markets = new Map(f.markets.map((m) => [m.id, m as Market]))
    this.holdings = new Map(f.holdings.map((h) => [h.id, h]))
    this.extras.clear()
    for (const g of this.games.values()) {
      g.venues = VENUES.filter((v) => [...this.markets.values()].some((m) => m.gameId === g.id && m.venue === v))
      const x = new GameExtras(g.id)
      x.info = f.info?.find((i) => i.id === g.id) ?? null
      this.extras.set(g.id, x)
    }
    for (const m of this.markets.values()) this.observe(m, 0)
    this.pnl.clear()
    this.pnlAt = 0
    this.samplePnl(0)
  }

  /** Move to `t`. Backwards replays from the start. */
  seek(t: number) {
    const target = Math.max(0, Math.min(t, this.duration))
    if (target < this.t) this.reset()
    this.advance(target)
  }

  restart() { this.reset() }

  /** The next moment worth watching: the score changing. */
  nextMoment(): number | null {
    const e = this.fixture.events.find((x) => x.t > this.t
      && (x.type === 'feed' ? x.moment : x.type === 'score' && !this.hasFeed))
    return e?.t ?? null
  }

  private advance(target: number) {
    const ev = this.fixture.events
    for (;;) {
      const e = ev[this.cursor]
      const grid = this.pnlAt + PNL_EVERY_MS
      if (e && e.t <= target && e.t <= grid) {
        this.cursor++
        this.apply(e)
      } else if (grid <= target) {
        this.pnlAt = grid
        this.samplePnl(grid)
      } else break
    }
    this.t = target
  }

  private observe(m: Market, t: number) {
    this.extras.get(m.gameId)?.observe(m, this.games.get(m.gameId)!, true, this.startMs + t)
  }

  private samplePnl(t: number) {
    for (const g of this.games.values()) {
      const mine = [...this.holdings.values()].filter((h) => this.markets.get(h.marketId)?.gameId === g.id).map((h) => this.position(h))
      const e = exposure(mine)
      if (e.pnlUsd === null) continue
      let line = this.pnl.get(g.id)
      if (!line) this.pnl.set(g.id, (line = new SeriesBuf(`pnl:${g.id}`, g.id)))
      line.push(Math.floor((this.startMs + t) / 1000), Math.round(e.pnlUsd * 100) / 100)
    }
  }

  private apply(e: FixtureEvent) {
    if (e.type === 'score') {
      const g = this.games.get(e.gameId)!
      const was = g.score
      g.score = e.score
      g.status = e.status
      const x = this.extras.get(g.id)!
      x.onStart(g)
      if (!this.hasFeed && was && (was.home !== e.score.home || was.away !== e.score.away)) {
        const scorer = e.score.home > was.home ? g.home : g.away
        x.add({
          id: `score:${e.t}`, at: new Date(this.startMs + e.t).toISOString(), kind: 'score', source: 'espn',
          title: `${scorer.short} score`, detail: `${g.away.short} ${e.score.away}, ${g.home.short} ${e.score.home}`,
          clock: [e.score.period, e.score.clock].filter(Boolean).join(' ') || undefined, score: [e.score.away, e.score.home],
        })
      }
      return
    }
    if (e.type === 'feed') {
      this.extras.get(e.gameId)!.add({ ...e.event, at: e.event.at ?? new Date(this.startMs + e.t).toISOString() })
      return
    }
    if (e.type === 'win') {
      this.games.get(e.gameId)!.homeWin = e.homeWin
      this.extras.get(e.gameId)!.line(`win:${e.gameId}`).push(Math.floor((this.startMs + e.t) / 1000), e.homeWin)
      return
    }
    const m = this.markets.get(e.marketId)!
    switch (e.type) {
      case 'price':
        if (m.status !== 'resolved') { m.yesPrice = e.yes; m.noPrice = e.no }
        this.observe(m, e.t)
        return
      case 'close':
        if (m.status === 'open') m.status = 'closed'
        return
      case 'resolve':
        m.status = 'resolved'
        m.outcome = e.outcome
        m.yesPrice = e.outcome ? 1 : 0
        m.noPrice = e.outcome ? 0 : 1
    }
  }

  private position(h: Holding): UnifiedPosition {
    const m = this.markets.get(h.marketId)!
    const mark = h.side === 'yes' ? m.yesPrice : m.noPrice ?? (m.yesPrice === null ? null : 1 - m.yesPrice)
    const value = mark === null ? null : h.contracts * mark
    const g = this.games.get(m.gameId)
    return {
      id: h.id, venue: m.venue, gameId: m.gameId, marketId: m.id, marketTitle: m.title,
      subtitle: g ? `${g.away.short} at ${g.home.short}` : undefined,
      side: h.side, contracts: h.contracts, avgPriceUsd: h.costUsd / h.contracts, markPriceUsd: mark,
      costUsd: h.costUsd, valueUsd: value, pnlUsd: value === null ? null : value - h.costUsd,
      status: m.status === 'resolved' ? (m.outcome === (h.side === 'yes') ? 'claimable' : 'settled') : 'open',
      url: m.url,
    }
  }

  /** Games and positions always; one game's markets, feed and lines when asked. */
  records(gameId: string | null): Records {
    const out = emptyRecords()
    for (const g of this.games.values()) out.games[g.id] = structuredClone(g)
    for (const h of this.holdings.values()) out.positions[h.id] = this.position(h)
    if (gameId) {
      const x = this.extras.get(gameId)
      const keys = new Set([...this.markets.keys(), `win:${gameId}`])
      x?.write(out, keys)
      for (const part of this.pnl.get(gameId)?.parts() ?? []) out.series[part.id] = part
      for (const m of this.markets.values()) if (m.gameId === gameId) out.markets[m.id] = { ...structuredClone(m), base: x?.base(m.id) }
    }
    return out
  }
}
