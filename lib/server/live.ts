// SERVER-ONLY. Live mode: one poller per source, shared by every viewer, running
// only while somebody is watching. Pollers fill caches; compose() turns caches
// into a viewer's state. Nothing here talks to a browser.

import { z } from 'zod'
import overridesJson from '../../config/match-overrides.json'
import type {
  FeedEvent, Game, LeagueId, Market, Records, SourceStatus, Team, UnifiedPosition, Venue,
} from '../model/types'
import { emptyRecords } from '../model/types'
import { winnerOdds } from '../model/odds'
import { exposure } from '../model/exposure'
import { SeriesBuf } from '../model/series'
import { shortWallet } from '../model/format'
import { etDate, findGame, gameId, parseKalshiTicker, parseTitle } from '../matching/match'
import { homeFirst, LEAGUES } from '../matching/teams'
import { gameFor, tokenFor } from '../matching/listed'
import * as jup from '../adapters/jupiter'
import * as kalshi from '../adapters/kalshi'
import * as world from '../adapters/world'
import * as espn from '../adapters/espn'
import * as news from '../adapters/news'
import { fetchHistory } from '../adapters/polymarket'
import { GameExtras } from './extras'
import { GoalWatch, SOURCE_LABEL, type GoalTarget, type ScoreSeen } from './goals'
import { env } from './env'
import { demoEvents, demoGame, demoHistory, demoMarkets, demoSchema, type Demo, type DemoControl } from './demo'

const overrides = z.record(z.string(), z.string()).parse(overridesJson)

const SEC = 1000
const LINGER_MS = 20 * SEC
const WINDOW_BACK_MS = 12 * 3600 * SEC
const WINDOW_AHEAD_MS = 8 * 24 * 3600 * SEC
const GAME_MAX_MS = 5 * 3600 * SEC
const MAX_MARKETS_PER_VENUE = 60
const MAX_FOCUS = 20
const MAX_WALLETS = 25
/** World lists a game about eight days ahead; anything older is for an earlier one. */
const WORLD_LISTED_MS = 9 * 24 * 3600 * SEC
/** Fills read per refresh of a game, so the public RPC is never swamped. */
const MAX_PRICED = 24
/** Traded World markets whose recent fills are read for the feed and the price line. */
const MAX_FILLS = 6
/** Price lines per game whose history is fetched from Polymarket. */
const MAX_HISTORY = 12
const HISTORY_S = 30 * 3600

/** Runs `fn` on an interval while at least one holder wants it. */
class Loop {
  private holders = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private linger: ReturnType<typeof setTimeout> | null = null
  private running = false
  private lastRun = 0

  constructor(private readonly fn: () => Promise<void>, private readonly everyMs: number) {}

  acquire(): () => void {
    this.holders++
    if (this.linger) { clearTimeout(this.linger); this.linger = null }
    if (this.holders === 1 && !this.timer && !this.running) {
      // Re-opened within the interval: wait out the rest of it instead of re-polling.
      this.schedule(Math.max(0, this.lastRun + this.everyMs - Date.now()))
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (--this.holders === 0) this.linger = setTimeout(() => this.stop(), LINGER_MS)
    }
  }

  /** Run now, or as soon as the current run ends. */
  poke() {
    if (this.running || this.holders === 0) return
    if (this.timer) clearTimeout(this.timer)
    this.schedule(0)
  }

  private schedule(ms: number) {
    this.timer = setTimeout(() => void this.tick(), ms)
  }

  private async tick() {
    this.timer = null
    this.running = true
    this.lastRun = Date.now()
    try { await this.fn() } catch (e) { console.error('[live] poller failed:', (e as Error).message) }
    this.running = false
    if (this.holders > 0 || this.linger) this.schedule(this.everyMs)
  }

  private stop() {
    this.linger = null
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }
}

interface Focus {
  refs: number
  polymarket: Market[]
  kalshi: Market[]
  world: Market[]
  worldLoop: Loop | null
  /** Poked once Polymarket's markets are in, so the price history doesn't wait a whole round for them. */
  historyLoop: Loop | null
  extras: GameExtras
  /** Polymarket market id -> its outcome token. */
  tokens: Map<string, string>
  historyAt: Map<string, number>
  detailAt: number
  /** The demo game's price lines are filled in from its script once, on first sight. */
  demoFilled?: boolean
  release: (() => void)[]
}

interface Wallet {
  refs: number
  jupiter: jup.JupPosition[] | null
  world: UnifiedPosition[] | null
  worldOther: number
  /** Profit over time per game, while somebody is watching. */
  pnl: Map<string, SeriesBuf>
  loops: Loop[]
  release: (() => void)[]
  sources: Map<string, SourceStatus>
}

export class LiveHub {
  version = 0
  private jupGames = new Map<LeagueId, jup.JupGame[]>()
  private kalshiGames = new Map<LeagueId, kalshi.KalshiGame[]>()
  private worldMarkets: world.WorldMarket[] = []
  private worldByMint = new Map<string, world.WorldMarket>()
  private worldMints = new Set<string>()
  private scores = new Map<string, jup.JupScore>()
  private games = new Map<string, Game>()
  private espnGames = new Map<string, espn.EspnGame>()
  private boardAt = new Map<string, number>()
  /** Scores and results across the slate, for the front page. */
  private slateEvents: FeedEvent[] = []
  private focus = new Map<string, Focus>()
  private wallets = new Map<string, Wallet>()
  private sources = new Map<string, SourceStatus>()
  private slate: Loop[]
  /** The fast goal path (goals.ts): on only where asked for (the bot), so the app doesn't double every request. */
  readonly goals: GoalWatch | null

  /** The demo game (demo.ts): the bot owns it (`demo` below); the app reads it from the bot (BOT_URL). */
  private demoControl: DemoControl | null
  private demoState: Demo | null = null
  private demoRetryAt = 0
  private demoFailedSince = 0

  constructor(opts: { goals?: boolean; demo?: DemoControl } = {}) {
    this.demoControl = opts.demo ?? null
    this.goals = opts.goals ? new GoalWatch(() => this.goalTargets()) : null
    this.goals?.onScore((s) => this.scored(s))
    this.slate = [
      new Loop(() => this.pollJupGames(), env.jupKey ? 45 * SEC : 120 * SEC),
      new Loop(() => this.pollWorldCatalog(), 30 * SEC),
      new Loop(() => this.pollScores(), 10 * SEC),
      new Loop(() => this.pollBoards(), 10 * SEC),
    ]
    if (env.showKalshi) this.slate.push(new Loop(() => this.pollKalshiGames(), 30 * SEC))
    // The demo game's clock and score move every second, on the slate too (the /demo-market page).
    this.slate.push(new Loop(() => this.pollDemo(), SEC))
    this.source('polymarket', 'Polymarket markets', 'loading')
    this.source('world', 'World markets', 'loading', 'Reading World from Solana. The first load takes about 30 seconds')
    if (env.showKalshi) this.source('kalshi', 'Kalshi markets', 'loading')
    this.source('scores', 'Scores', 'loading')
    if (env.showEspn) this.source('espn', 'Plays, injuries and TV (ESPN)', 'loading')
    if (env.showNews) this.source('news', 'Headlines (Google News)', 'off', 'Starts on a game page')
  }

  private source(id: string, label: string, state: SourceStatus['state'], detail?: string) {
    this.sources.set(id, { id, label, state, detail })
    this.version++
  }

  /** Run one source's work, recording whether it is up. A failure keeps the last good data. */
  private async track(target: Map<string, SourceStatus>, id: string, label: string, fn: () => Promise<string | undefined | void>) {
    try {
      const detail = await fn()
      target.set(id, { id, label, state: 'ok', detail: detail ?? undefined })
    } catch (e) {
      target.set(id, { id, label, state: 'error', detail: (e as Error).message })
    }
    this.version++
  }

  // ── Slate pollers ──────────────────────────────────────

  private pollJupGames = () => this.track(this.sources, 'polymarket', 'Polymarket markets', async () => {
    for (const league of env.leagues) this.jupGames.set(league, await jup.fetchLeagueGames(league))
    this.rebuild()
  })

  private pollKalshiGames = () => this.track(this.sources, 'kalshi', 'Kalshi markets', async () => {
    for (const league of env.leagues) this.kalshiGames.set(league, await kalshi.fetchLeagueGames(league))
    this.rebuild()
  })

  private worldAt = 0
  private pollWorldCatalog = async () => {
    // Checked often so a failed load retries soon; a good one lasts ten minutes.
    if (Date.now() - this.worldAt < 600 * SEC) return
    await this.loadWorldCatalog()
  }

  private loadWorldCatalog = () => this.track(this.sources, 'world', 'World markets', async () => {
    const c = await world.fetchCatalog()
    this.worldMarkets = c.markets
    this.worldMints = c.allMints
    this.worldByMint = new Map(c.markets.flatMap((m) => [[m.yesMint, m], [m.noMint, m]]))
    this.worldAt = Date.now()
    this.rebuild()
    for (const w of this.wallets.values()) w.loops.at(-1)?.poke()
    for (const f of this.focus.values()) f.worldLoop?.poke()
    return `${c.markets.length} game markets read from Solana`
  })

  private pollScores = async () => {
    const now = Date.now()
    const ids: string[] = []
    for (const g of this.games.values()) {
      const start = Date.parse(g.startsAt)
      if (start - 30 * 60 * SEC > now || now - start > GAME_MAX_MS) continue
      const known = g.externalIds.jupiterEventIds.map((id) => this.scores.get(id))
      if (known.some((s) => s?.status === 'final')) continue
      ids.push(...g.externalIds.jupiterEventIds)
    }
    if (!ids.length) {
      this.source('scores', 'Scores', 'ok', 'No games in progress')
      return
    }
    await this.track(this.sources, 'scores', 'Scores', async () => {
      for (const s of await jup.fetchScores(ids)) this.scores.set(s.eventId, s)
      this.rebuild()
    })
  }

  /** ESPN's scoreboard, one request per league and New York date on the slate. */
  private pollBoards = async () => {
    if (!env.showEspn || !this.games.size) return
    const now = Date.now()
    const want = new Map<string, { league: LeagueId; date: string; every: number }>()
    for (const g of this.games.values()) {
      const start = Date.parse(g.startsAt)
      if (start > now + 3 * 24 * 3600 * SEC) continue
      const date = etDate(g.startsAt)
      const on = now > start - 20 * 60 * SEC && now < start + GAME_MAX_MS && this.espnOf(g)?.status !== 'final'
      const key = `${g.league}:${date}`
      const every = on ? 10 * SEC : 600 * SEC
      want.set(key, { league: g.league, date, every: Math.min(every, want.get(key)?.every ?? Infinity) })
    }
    const due = [...want].filter(([key, w]) => now - (this.boardAt.get(key) ?? 0) >= w.every)
    if (!due.length) return
    await this.track(this.sources, 'espn', 'Plays, injuries and TV (ESPN)', async () => {
      for (const [key, w] of due) {
        const list = await espn.fetchScoreboard(w.league, w.date)
        this.boardAt.set(key, Date.now())
        for (const e of list) this.seeBoard(e)
      }
      for (const [id, e] of this.espnGames) if (Date.parse(e.startsAt) < now - 2 * WINDOW_BACK_MS) this.espnGames.delete(id)
      this.rebuild()
    })
  }

  /** Watched games that are live, or start within 15 minutes (for a baseline score). */
  private goalTargets(): GoalTarget[] {
    const now = Date.now()
    const out: GoalTarget[] = []
    for (const [id, f] of this.focus) {
      const g = this.games.get(id)
      if (!g || g.status === 'final' || g.demo) continue
      if (g.status !== 'live' && Date.parse(g.startsAt) - now > 15 * 60 * SEC) continue
      const tokens = f.polymarket.flatMap((m) => m.kind === 'winner' && (m.pick === 'home' || m.pick === 'away' || m.pick === 'draw') && f.tokens.get(m.id)
        ? [{ pick: m.pick, token: f.tokens.get(m.id)! }] : [])
      out.push({ game: g, espn: this.espnOf(g) ?? null, date: etDate(g.startsAt), tokens })
    }
    return out
  }

  /** A new score from the fast path: on the game's feed at once, so the Feed's plays (and the goal guard) see it now. */
  private scored(s: ScoreSeen) {
    const f = this.focus.get(s.gameId)
    const g = this.games.get(s.gameId)
    if (!f || !g) return
    const team = g[s.side].short
    f.extras.add({
      id: `fast:${s.home}-${s.away}`, at: new Date(s.seenAt).toISOString(), kind: 'score', source: s.source === 'jupiter' ? 'polymarket' : 'espn',
      title: s.source === 'drill' ? `Drill: ${team} score` : `${team} score`,
      detail: `${g.away.short} ${s.away}, ${g.home.short} ${s.home} · first seen by ${SOURCE_LABEL[s.source]}`,
      score: [s.away, s.home],
    })
    this.version++
  }

  /** A pretend goal for a timing drill: as if a source had just shown it. */
  /** `base`: the score already on chain, which earlier drills may have moved past the real one. */
  drillGoal(gameId: string, side: 'home' | 'away', base?: { home: number; away: number }): ScoreSeen | null {
    if (!this.goals || !this.focus.has(gameId)) return null
    this.goals.prime(gameId, base?.home ?? 0, base?.away ?? 0)
    const was = this.goals.score(gameId)!
    return this.goals.seen(gameId, was.home + (side === 'home' ? 1 : 0), was.away + (side === 'away' ? 1 : 0), 'drill')
  }

  private espnOf(g: Game): espn.EspnGame | undefined {
    for (const e of this.espnGames.values()) {
      if (e.league === g.league && e.home.code === g.home.code && e.away.code === g.away.code
        && Math.abs(Date.parse(e.startsAt) - Date.parse(g.startsAt)) < 24 * 3600 * SEC) return e
    }
    return undefined
  }

  /** Keep a scoreboard row, and put what changed on the front page's feed. */
  private seeBoard(e: espn.EspnGame) {
    const was = this.espnGames.get(e.eventId)
    this.espnGames.set(e.eventId, e)
    if (!was) return
    const id = gameId(e.league, e.startsAt, e.away, e.home)
    const line = e.score ? `${e.away.short} ${e.score.away}, ${e.home.short} ${e.score.home}` : ''
    const push = (kind: 'score' | 'status', title: string) => {
      this.slateEvents = [{
        id: `slate:${e.eventId}:${kind}:${e.status}:${e.score?.away ?? 0}-${e.score?.home ?? 0}`, gameId: id, at: new Date().toISOString(), kind, source: 'espn' as const,
        title, detail: e.score ? [e.score.period, e.score.clock].filter(Boolean).join(' ') || undefined : undefined,
        score: e.score ? [e.score.away, e.score.home] as [number, number] : undefined,
      }, ...this.slateEvents].slice(0, 30)
    }
    if (was.status !== e.status) {
      if (e.status === 'live') push('status', `${e.away.short} at ${e.home.short} is under way`)
      if (e.status === 'final') push('status', `Final: ${line}`)
      return
    }
    if (!e.score || !was.score || (e.score.home === was.score.home && e.score.away === was.score.away)) return
    const lead = (s: { home: number; away: number }) => Math.sign(s.home - s.away)
    // In basketball somebody scores every 20 seconds: only a change of lead is news.
    if (e.league === 'nba' && (lead(e.score) === lead(was.score) || lead(e.score) === 0)) return
    const scorer = e.score.home > was.score.home ? e.home : e.away
    push('score', e.league === 'nba' ? `${scorer.short} take the lead: ${line}` : `${scorer.short} score: ${line}`)
  }

  // ── Games ──────────────────────────────────────────────

  private rebuild() {
    const now = Date.now()
    const games = new Map<string, Game>()

    for (const list of this.jupGames.values()) {
      for (const j of list) {
        const id = gameId(j.league, j.startsAt, j.away, j.home)
        const g = games.get(id) ?? {
          id, league: j.league, away: j.away, home: j.home, startsAt: j.startsAt, status: 'scheduled' as const,
          externalIds: { jupiterEventIds: [] },
        }
        g.externalIds.jupiterEventIds.push(j.eventId)
        games.set(id, g)
        const odds = winnerOdds(j.winners.map((m) => jup.toMarket(m, g, j.eventId)))
        if (odds) g.odds = { ...g.odds, polymarket: odds }
      }
    }

    for (const list of this.kalshiGames.values()) {
      for (const k of list) {
        const forced = overrides[`kalshi:${k.ref.suffix}`]
        let g = forced ? games.get(forced) ?? null
          : findGame(games.values(), { league: k.ref.league, teams: [k.ref.away, k.ref.home], date: k.ref.date })
        if (!g && k.startsAtApprox) {
          const id = `${k.ref.league}-${k.ref.date}-${k.ref.away.code}-${k.ref.home.code}`
          g = {
            id, league: k.ref.league, away: k.ref.away, home: k.ref.home, startsAt: k.startsAtApprox, startApprox: true,
            status: 'scheduled', externalIds: { jupiterEventIds: [] },
          }
          games.set(id, g)
        }
        if (!g) continue
        g.externalIds.kalshiSuffix = k.ref.suffix
        const odds = winnerOdds(k.markets.map((m) => kalshi.toMarket(m, g)))
        if (odds) g.odds = { ...g.odds, kalshi: odds }
      }
    }

    for (const [id, g] of games) {
      const start = Date.parse(g.startsAt)
      if (start < now - WINDOW_BACK_MS || start > now + WINDOW_AHEAD_MS) { games.delete(id); continue }
      const s = g.externalIds.jupiterEventIds.map((e) => this.scores.get(e)).find(Boolean)
      if (s && s.status !== 'scheduled') {
        g.status = s.status
        if (s.score) g.score = s.score
      } else if (now - start > GAME_MAX_MS) g.status = 'final'
      else if (now >= start && !g.startApprox) g.status = 'live'
      const e = this.espnOf(g)
      if (!e) continue
      g.tv = e.tv.length ? e.tv : undefined
      // The league scoreboard has the clock and possession; it wins when it has the game.
      if (e.status === 'live' || e.status === 'final') {
        g.status = e.status
        if (e.score) g.score = e.score
        g.homeWin = e.homeWin ?? undefined
      } else if (e.status === 'scheduled' && g.status === 'live') g.status = 'scheduled'
    }
    // A game that drops out of every open list (Kalshi closes it) keeps its page while watched.
    for (const id of this.focus.keys()) {
      const old = this.games.get(id)
      if (!games.has(id) && old) games.set(id, old)
    }
    const worldTeams = new Set(this.worldMarkets.flatMap((m) => m.name.kind === 'total'
      ? [`${m.name.league}:${m.name.away.code}@${m.name.home.code}`] : [`${m.name.league}:${m.name.team.code}`]))
    for (const g of games.values()) {
      const on: Venue[] = []
      if (worldTeams.has(`${g.league}:${g.away.code}@${g.home.code}`) || worldTeams.has(`${g.league}:${g.home.code}`) || worldTeams.has(`${g.league}:${g.away.code}`)) on.push('world')
      if (g.externalIds.jupiterEventIds.length) on.push('polymarket')
      if (g.externalIds.kalshiSuffix) on.push('kalshi')
      g.venues = on
    }
    this.games = games
    this.showDemo()
    this.version++
  }

  /** The demo game as it stands: the bot's own, or the bot's as last read. */
  demo(): Demo | null { return this.demoControl ? this.demoControl.state : this.demoState }

  private isDemo(id: string) { return this.demo()?.id === id || this.games.get(id)?.demo === true }

  /** The app reads the demo from the bot every second; a bot that doesn't answer is asked again in 10 s. */
  private pollDemo = async () => {
    if (!this.demoControl && Date.now() >= this.demoRetryAt) {
      try {
        const url = process.env.BOT_URL ?? 'http://127.0.0.1:3101'
        const key = process.env.DEMO_KEY
        const r = await fetch(`${url}/demo`, { headers: key ? { 'x-demo-key': key } : {}, signal: AbortSignal.timeout(1_500), cache: 'no-store' })
        if (!r.ok) throw new Error(String(r.status))
        this.demoState = z.object({ state: demoSchema.nullable() }).parse(await r.json()).state
        this.demoFailedSince = 0
      } catch {
        this.demoRetryAt = Date.now() + 10_000
        this.demoFailedSince ||= Date.now()
        // No bot for a minute: no demo (its markets couldn't trade anyway).
        if (Date.now() - this.demoFailedSince > 60_000 && this.demoState) { this.games.delete(this.demoState.id); this.demoState = null }
      }
    }
    if (this.showDemo()) this.version++
  }

  /** Read the bot again now (after a button). */
  async pokeDemo() { this.demoRetryAt = 0; await this.pollDemo() }

  /** The demo game on the slate, and its venues, score and plays on its page when watched. */
  private showDemo(now = Date.now()): boolean {
    const d = this.demo()
    if (!d) return false
    const g = demoGame(d, now)
    this.games.set(d.id, g)
    const f = this.focus.get(d.id)
    if (!f) return true
    if (!f.demoFilled) {
      f.demoFilled = true
      for (const [mid, pts] of demoHistory(d, now)) f.extras.backfill(mid, g, pts)
    }
    const markets = demoMarkets(d, now)
    f.polymarket = markets.filter((m) => m.venue === 'polymarket')
    f.kalshi = markets.filter((m) => m.venue === 'kalshi')
    f.world = markets.filter((m) => m.venue === 'world')
    // World's price is its last trade: each trade is a point on its line, at the time it traded.
    for (const m of f.world) if (m.yesPrice !== null && m.pricedAt) f.extras.line(m.id).push(Math.floor(Date.parse(m.pricedAt) / 1000), m.yesPrice)
    this.observe(g, f, markets)
    for (const e of demoEvents(d, now)) f.extras.add(e)
    // In the bot, a new score goes down the fast path, as a scoreboard's would (the first call is the baseline).
    if (g.score && g.status !== 'scheduled') this.goals?.seen(d.id, g.score.home, g.score.away, 'demo')
    return true
  }

  // ── One game ───────────────────────────────────────────

  watchGame(id: string): () => void {
    let f = this.focus.get(id)
    if (!f) {
      if (this.focus.size >= MAX_FOCUS) return () => undefined
      const focus: Focus = {
        refs: 0, polymarket: [], kalshi: [], world: [], worldLoop: null, historyLoop: null, extras: new GameExtras(id),
        tokens: new Map(), historyAt: new Map(), detailAt: 0, release: [],
      }
      // The demo game has no venues to read: showDemo fills its page, and these stand down.
      const real = (fn: (id: string, f: Focus) => Promise<unknown>) => async () => { if (!this.isDemo(id)) await fn(id, focus) }
      focus.worldLoop = new Loop(real(this.pollFocusWorld), 45 * SEC)
      focus.historyLoop = new Loop(real(this.pollFocusHistory), 30 * SEC)
      const loops = [
        new Loop(real(this.pollFocusPolymarket), 10 * SEC),
        focus.worldLoop,
        new Loop(real(this.pollFocusDetail), 8 * SEC),
        focus.historyLoop,
        new Loop(real(this.pollFocusNews), 300 * SEC),
        ...(env.showKalshi ? [new Loop(real(this.pollFocusKalshi), 8 * SEC)] : []),
      ]
      focus.release = loops.map((l) => l.acquire())
      this.focus.set(id, focus)
      f = focus
    }
    f.refs++
    this.goals?.start()
    const held = f
    let released = false
    return () => {
      if (released) return
      released = true
      if (--held.refs > 0) return
      setTimeout(() => {
        if (held.refs > 0 || this.focus.get(id) !== held) return
        held.release.forEach((r) => r())
        this.focus.delete(id)
          }, LINGER_MS)
    }
  }

  private pollFocusPolymarket = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g?.externalIds.jupiterEventIds.length) return
    await this.track(this.sources, 'polymarket', 'Polymarket markets', async () => {
      const out: Market[] = []
      const had = f.tokens.size
      for (const e of g.externalIds.jupiterEventIds) {
        for (const m of await jup.fetchEventMarkets(e)) {
          const row = jup.toMarket(m, g, e)
          out.push(row)
          const token = jup.tokenId(m)
          if (token) f.tokens.set(row.id, token)
        }
      }
      f.polymarket = stamp(out)
      this.observe(g, f, out)
      // The history poll ran when the page opened, before these tokens were known: run it again now
      // instead of in 30 s, so the price line is there almost at once.
      if (f.tokens.size > had) f.historyLoop?.poke()
    })
  }

  private pollFocusKalshi = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    const suffix = g?.externalIds.kalshiSuffix
    if (!g || !suffix) return
    await this.track(this.sources, 'kalshi', 'Kalshi markets', async () => {
      f.kalshi = stamp((await kalshi.fetchGameMarkets(g.league, suffix)).map((m) => kalshi.toMarket(m, g)))
      this.observe(g, f, f.kalshi)
    })
  }

  /** World markets this game can be shown with, certain ones first. */
  private worldFor(g: Game): { market: world.WorldMarket; byTeam: boolean }[] {
    const out: { market: world.WorldMarket; byTeam: boolean }[] = []
    for (const market of this.worldMarkets) {
      const n = market.name
      if (n.league !== g.league) continue
      if (n.kind === 'total') {
        if (n.away.code === g.away.code && n.home.code === g.home.code) out.push({ market, byTeam: false })
      } else if (n.team.code === g.home.code || n.team.code === g.away.code) out.push({ market, byTeam: true })
    }
    return out
  }

  /** Each side's winner token for this game, when the listing dates say which it is. */
  private byListing(g: Game, markets: world.WorldMarket[]): Map<string, world.WorldMarket> {
    const pick = (code: string) => tokenFor(markets.flatMap((m) => {
      const listedAt = world.knownCreatedAt(m)
      return m.name.kind === 'winner' && m.name.team.code === code && listedAt !== null ? [{ m, listedAt }] : []
    }), Date.parse(g.startsAt))
    const home = pick(g.home.code), away = pick(g.away.code)
    const out = new Map<string, world.WorldMarket>()
    // A game's two sides go up together. One without the other isn't enough.
    if (home && away && Math.abs(home.listedAt - away.listedAt) < 20 * 60 * SEC) {
      out.set(g.home.code, home.m)
      out.set(g.away.code, away.m)
    }
    return out
  }

  private pollFocusWorld = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g || !this.worldMarkets.length) return
    await this.track(this.sources, 'world', 'World markets', async () => {
      const start = Date.parse(g.startsAt)
      const old = new Map(f.world.map((m) => [m.id, m]))
      const keep: { market: world.WorldMarket; byTeam: boolean }[] = []
      const show = () => {
        const dated = this.byListing(g, keep.map((c) => c.market))
        f.world = keep.flatMap((c) => {
          const team = c.market.name.kind === 'winner' ? c.market.name.team.code : null
          const mine = team ? dated.get(team) : undefined
          // Once this game's token is known, the same team's other nights don't belong here.
          if (mine && mine !== c.market) return []
          const was = f.world.find((m) => m.id === `world:${c.market.yesMint}`) ?? old.get(`world:${c.market.yesMint}`) ?? null
          return [toWorldMarket(c.market, g, c.byTeam, was, mine === c.market)]
        })
        this.version++
      }
      // An NFL team hosts another once a season, so a total is that game. Other
      // leagues repeat pairings, and a winner or spread names no opponent: those
      // must also have been listed in the days before this game.
      const certain = (c: { market: world.WorldMarket }) => c.market.name.kind === 'total' && g.league === 'nfl'
      const recent = (created: number | null) => created !== null && created >= start - WORLD_LISTED_MS && created <= start + GAME_MAX_MS
      const all = this.worldFor(g)
      for (const c of all) if (certain(c) || recent(world.knownCreatedAt(c.market))) keep.push(c)
      show()
      // Dates not known yet arrive one at a time; show each as it does.
      for (const c of all) {
        if (certain(c) || world.knownCreatedAt(c.market) !== null) continue
        if (recent(await world.createdAt(c.market))) {
          keep.push(c)
          show()
        }
      }
      const oi = await world.fetchOpenInterest(keep.map((c) => c.market))
      for (const m of f.world) m.openInterest = oi.get(m.id.slice('world:'.length)) ?? null
      this.version++
      // Only a market somebody holds has traded.
      const traded = keep.filter((c) => (oi.get(c.market.yesMint) ?? 0) > 0)
        .filter((c) => f.world.some((m) => m.id === `world:${c.market.yesMint}`))
        .sort((a, b) => Number(a.byTeam) - Number(b.byTeam) || (oi.get(b.market.yesMint) ?? 0) - (oi.get(a.market.yesMint) ?? 0))
      for (const c of traded.slice(0, MAX_PRICED)) {
        const fill = await world.lastTrade(c.market)
        const m = f.world.find((x) => x.id === `world:${c.market.yesMint}`)
        if (m && fill) priceWorld(m, fill)
        this.version++
      }
      this.observe(g, f, f.world)
      for (const c of traded.slice(0, MAX_FILLS)) {
        const key = `world:${c.market.yesMint}`
        const fills = await world.recentFills(c.market)
        const line = f.extras.line(key)
        for (const x of [...fills].reverse()) line.push(Math.floor(x.at / 1000), x.yesPrice)
        for (const x of fills) {
          f.extras.add({
            id: `trade:world:${x.signature}:${key}`, at: new Date(x.at).toISOString(), kind: 'trade', source: 'world',
            title: `${shortWallet(x.trader)} ${x.shares > 0 ? 'bought' : 'sold'} ${x.side === 'yes' ? 'Yes' : 'No'} on ${worldTitle(c.market)}`,
            detail: f.world.find((m) => m.id === key)?.byTeam ? 'World names the team, not the game' : undefined,
            // Paid in something other than dollars: the size in shares is all that's known.
            amount: x.dollars !== 0 ? Math.abs(x.dollars) : undefined, marketIds: [key], to: x.yesPrice, url: world.WORLD_URL,
          })
        }
        this.version++
      }
      return `${this.worldMarkets.length} game markets read from Solana`
    })
  }

  /** Lines drawn for everyone on a game: the result and the busiest lines. */
  private charted(f: Focus): Set<string> {
    const keys = new Set<string>([`win:${f.extras.gameId}`])
    const busy = f.polymarket.filter((m) => m.status === 'open' && (m.kind === 'spread' || m.kind === 'total') && m.pick !== 'under')
      .sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0)).slice(0, 4)
    for (const m of [...f.polymarket.filter((x) => x.kind === 'winner'), ...busy]) keys.add(m.id)
    for (const m of f.kalshi) if (m.kind === 'winner') keys.add(m.id)
    for (const m of f.world) if (f.extras.hasLine(m.id)) keys.add(m.id)
    return keys
  }

  private heldIds(): Set<string> {
    const ids = new Set<string>()
    for (const w of this.wallets.values()) {
      for (const p of w.jupiter ?? []) ids.add(`polymarket:${p.marketId}`)
      for (const p of w.world ?? []) ids.add(p.marketId)
    }
    return ids
  }

  private observe(g: Game, f: Focus, markets: Market[]) {
    const keys = this.charted(f), held = this.heldIds()
    f.extras.onStart(g)
    for (const m of markets) f.extras.observe(m, g, keys.has(m.id) || held.has(m.id))
  }

  /** Plays, injuries, form and the sportsbook line. */
  private pollFocusDetail = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    const e = g && this.espnOf(g)
    if (!env.showEspn || !g || !e) return
    const on = e.status === 'live' || (Date.now() > Date.parse(e.startsAt) - 10 * 60 * SEC && e.status === 'scheduled')
    if (Date.now() - f.detailAt < (on ? (this.goals ? 3 : 8) : e.status === 'final' ? 300 : 120) * SEC) return
    await this.track(this.sources, 'espn', 'Plays, injuries and TV (ESPN)', async () => {
      const d = await espn.fetchDetail(e)
      f.extras.setDetail(g, d, e.records)
      f.detailAt = Date.now()
      // The newest scoring play's score, for the goal watch.
      const last = [...d.plays].reverse().find((p) => p.scoring)
      if (this.goals && e.status === 'live') this.goals.seen(id, last?.home ?? 0, last?.away ?? 0, 'espn-plays')
    })
  }

  /** Where each price came from: Polymarket's own history. */
  private pollFocusHistory = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g) return
    const now = Date.now()
    const held = this.heldIds(), keys = this.charted(f)
    const due = f.polymarket
      .filter((m) => (keys.has(m.id) || held.has(m.id)) && f.tokens.has(m.id) && !f.historyAt.has(m.id))
      .sort((a, b) => Number(held.has(b.id)) - Number(held.has(a.id)) || Number(a.kind !== 'winner') - Number(b.kind !== 'winner'))
      .slice(0, Math.max(0, MAX_HISTORY - f.historyAt.size))
    const start = Math.floor(Date.parse(g.startsAt) / 1000)
    const from = Math.min(Math.floor(now / 1000) - HISTORY_S, start - 3600)
    for (const m of due) {
      f.historyAt.set(m.id, now)
      try {
        // Minute detail once the game is close; a day's shape before that.
        const near = now / 1000 > start - 3600
        const wide = await fetchHistory(f.tokens.get(m.id)!, from)
        const fine = near ? await fetchHistory(f.tokens.get(m.id)!, start - 3600) : []
        const cut = fine[0]?.[0] ?? Infinity
        f.extras.backfill(m.id, g, [...wide.filter((p) => p[0] < cut), ...fine])
      } catch {
        // No history is a shorter line, not a broken page. Tried again in ten minutes.
        setTimeout(() => f.historyAt.delete(m.id), 600 * SEC).unref?.()
      }
      this.version++
    }
  }

  /** Headlines for the game. */
  private pollFocusNews = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g || !env.showNews) return
    await this.track(this.sources, 'news', 'Headlines (Google News)', async () => {
      const sport = { nfl: 'NFL', nba: 'NBA', nhl: 'NHL', epl: 'Premier League' }[g.league]
      const team = (t: Team) => ({ names: [...new Set(g.league === 'epl' ? [t.name, t.short] : [t.short, t.name])] })
      f.extras.setHeadlines(await news.gameHeadlines(team(g.home), team(g.away), sport))
      this.version++
      return `${f.extras.news.length} headlines on this game`
    })
  }

  // ── One wallet ─────────────────────────────────────────

  watchWallet(address: string): () => void {
    let w = this.wallets.get(address)
    if (!w) {
      if (this.wallets.size >= MAX_WALLETS) return () => undefined
      const wallet: Wallet = {
        refs: 0, jupiter: null, world: null, worldOther: 0, pnl: new Map(),
        loops: [], release: [], sources: new Map(),
      }
      wallet.loops = [
        new Loop(() => this.track(wallet.sources, 'pos-jupiter', 'Polymarket positions', async () => {
          wallet.jupiter = await jup.fetchPositions(address)
          const hidden = wallet.jupiter.filter((p) => !venueOf(p.marketId) || !this.showJup(p)).length
          return hidden ? `${hidden} not on sports, left out` : undefined
        }), 10 * SEC),
        // Last, so a fresh catalog can poke it.
        new Loop(() => this.track(wallet.sources, 'pos-world', 'World positions', () => this.pollWorldPositions(address, wallet)), 30 * SEC),
      ]
      const sample = new Loop(async () => this.samplePnl(wallet), 10 * SEC)
      wallet.release = [...wallet.loops, sample].map((l) => l.acquire())
      this.wallets.set(address, wallet)
      w = wallet
    }
    w.refs++
    const held = w
    let released = false
    return () => {
      if (released) return
      released = true
      if (--held.refs > 0) return
      setTimeout(() => {
        if (held.refs > 0 || this.wallets.get(address) !== held) return
        held.release.forEach((r) => r())
        this.wallets.delete(address)
      }, LINGER_MS)
    }
  }

  private samplePnl(w: Wallet) {
    const by = new Map<string, UnifiedPosition[]>()
    for (const p of this.positions(w)) if (p.gameId) by.set(p.gameId, [...(by.get(p.gameId) ?? []), p])
    for (const [id, list] of by) {
      const e = exposure(list)
      if (e.pnlUsd === null) continue
      let line = w.pnl.get(id)
      if (!line) w.pnl.set(id, (line = new SeriesBuf(`pnl:${id}`, id)))
      if (line.push(Math.floor(Date.now() / 1000), Math.round(e.pnlUsd * 100) / 100)) this.version++
    }
  }

  private async pollWorldPositions(address: string, w: Wallet): Promise<string | undefined> {
    const all = (await world.fetchHoldings(address)).filter((h) => this.worldMints.has(h.mint))
    const mine = all.flatMap((h) => {
      const market = this.worldByMint.get(h.mint)
      return market ? [{ h, market }] : []
    })
    const before = new Map((w.world ?? []).map((p) => [p.id, p]))
    const build = (h: world.WorldHolding, market: world.WorldMarket, fill: world.Fill | null, cost: number | null): UnifiedPosition => {
      const side = h.mint === market.yesMint ? 'yes' as const : 'no' as const
      const { game, note } = this.worldGame(market)
      const mark = fill ? (side === 'yes' ? fill.yesPrice : 1 - fill.yesPrice) : null
      const value = mark === null ? null : mark * h.shares
      return {
        id: `world:${h.tokenAccount}`, venue: 'world', gameId: game?.id ?? null, marketId: `world:${market.yesMint}`,
        marketTitle: worldTitle(market), subtitle: game ? undefined : 'World names the team, not the game', side, contracts: h.shares,
        avgPriceUsd: cost === null ? null : cost / h.shares, markPriceUsd: mark, costUsd: cost, valueUsd: value,
        pnlUsd: cost === null || value === null ? null : value - cost,
        status: 'open', url: world.WORLD_URL, priceBasis: 'last-trade', note,
      }
    }
    // Show holdings at once; prices and cost follow.
    w.world = mine.map(({ h, market }) => before.get(`world:${h.tokenAccount}`) ?? build(h, market, null, null))
    w.worldOther = all.length - mine.length
    this.version++
    for (const [i, { h, market }] of mine.entries()) {
      if (market.name.kind === 'winner') await world.createdAt(market).catch(() => null)
      const fill = await world.lastTrade(market).catch(() => null)
      const cost = await world.costBasis(address, h, market).catch(() => null)
      if (w.world[i]) w.world[i] = build(h, market, fill, cost)
      this.version++
    }
    return w.worldOther ? `${w.worldOther} not on these leagues, left out` : undefined
  }

  /** The game a World market belongs to, only when there is exactly one it could be. */
  private worldGame(m: world.WorldMarket): { game: Game | null; note?: string } {
    const n = m.name
    const now = Date.now()
    const near = [...this.games.values()].filter((g) => g.league === n.league && g.status !== 'final' && Date.parse(g.startsAt) < now + WORLD_LISTED_MS)
    if (n.kind === 'total') {
      const hits = near.filter((g) => g.away.code === n.away.code && g.home.code === n.home.code)
      return { game: hits.length === 1 ? hits[0]! : null, note: n.league === 'nfl' ? undefined : 'Matched by teams' }
    }
    const plays = near.filter((g) => [g.home.code, g.away.code].includes(n.team.code))
    const listedAt = world.knownCreatedAt(m)
    if (n.kind === 'winner' && listedAt !== null) {
      // Finished games count here: a token left over from one is not for the next.
      const game = gameFor([...this.games.values()].filter((g) => g.league === n.league && [g.home.code, g.away.code].includes(n.team.code)), listedAt)
      return game ? { game, note: 'Matched by listing date' } : { game: null }
    }
    return plays.length === 1 ? { game: plays[0]!, note: 'Matched by team, World doesn’t name the game' } : { game: null }
  }

  private showJup(p: jup.JupPosition): boolean {
    return p.eventMetadata?.category === 'sports'
  }

  /** After a trade: re-read this wallet soon, and again past the server's cache. */
  nudgeWallet(address: string) {
    for (const ms of [2_500, 6_500]) {
      setTimeout(() => this.wallets.get(address)?.loops.forEach((l) => l.poke()), ms)
    }
  }

  watchSlate(): () => void {
    const releases = this.slate.map((l) => l.acquire())
    return () => releases.forEach((r) => r())
  }

  // ── Compose ────────────────────────────────────────────

  statuses(wallet: string | null): SourceStatus[] {
    const own = wallet ? this.wallets.get(wallet)?.sources.values() ?? [] : []
    return [...this.sources.values(), ...own]
  }

  records(gameIdWanted: string | null, wallet: string | null): Records {
    const out = emptyRecords()
    for (const g of this.games.values()) out.games[g.id] = g

    const held = wallet ? this.wallets.get(wallet) : undefined
    if (held) for (const p of this.positions(held)) out.positions[p.id] = p

    const g = gameIdWanted ? this.games.get(gameIdWanted) : undefined
    if (!g) {
      for (const e of this.slateEvents) if (this.games.has(e.gameId)) out.events[e.id] = e
    }
    if (g) {
      const f = this.focus.get(g.id)
      const heldIds = new Set(Object.values(out.positions).map((p) => p.marketId))
      for (const m of topMarkets(f?.polymarket ?? [], heldIds)) out.markets[m.id] = m
      for (const m of topMarkets(f?.kalshi ?? [], heldIds)) out.markets[m.id] = m
      for (const m of f?.world ?? []) out.markets[m.id] = m
      if (f) {
        for (const [id, m] of Object.entries(out.markets)) {
          const base = f.extras.base(id)
          if (base) out.markets[id] = { ...m, base }
        }
        const keys = this.charted(f)
        for (const id of heldIds) keys.add(id)
        f.extras.write(out, keys)
      }
      for (const part of held?.pnl.get(g.id)?.parts() ?? []) out.series[part.id] = part
    }
    return out
  }

  private *positions(w: Wallet): Generator<UnifiedPosition> {
    for (const p of w.jupiter ?? []) {
      const venue = venueOf(p.marketId)
      if (venue && this.showJup(p)) yield this.jupPosition(p, venue)
    }
    yield* w.world ?? []
  }

  private kalshiGame(ref: NonNullable<ReturnType<typeof parseKalshiTicker>>): Game | null {
    const forced = overrides[`kalshi:${ref.suffix}`]
    if (forced) return this.games.get(forced) ?? null
    return findGame(this.games.values(), { league: ref.league, teams: [ref.away, ref.home], date: ref.date })
  }

  private jupPosition(p: jup.JupPosition, venue: 'kalshi' | 'polymarket'): UnifiedPosition {
    const usd = (v: number | null) => (v === null ? null : v / 1e6)
    const eventId = p.eventMetadata?.eventId ?? null
    let g: Game | null = null
    if (eventId) g = [...this.games.values()].find((x) => x.externalIds.jupiterEventIds.includes(eventId)) ?? null
    if (!g && venue === 'kalshi') {
      const ref = parseKalshiTicker(p.marketId)
      if (ref) g = this.kalshiGame(ref)
    }
    if (!g && overrides[`${venue}:${p.marketId}`]) g = this.games.get(overrides[`${venue}:${p.marketId}`]!) ?? null
    const contracts = p.contractsDecimal ?? p.contracts ?? 0
    const cost = usd(p.totalCostUsd)
    const value = usd(p.valueUsd)
    const open = !p.marketMetadata?.result && p.marketMetadata?.status !== 'closed' && p.marketMetadata?.status !== 'cancelled'
    return {
      id: `${venue}:${p.pubkey}`, venue, gameId: g?.id ?? null, marketId: `${venue}:${p.marketId}`,
      marketTitle: p.marketMetadata?.title ?? p.eventMetadata?.title ?? p.marketId,
      subtitle: p.eventMetadata?.title ?? undefined,
      side: p.isYes ? 'yes' : 'no', contracts,
      avgPriceUsd: usd(p.avgPriceUsd), markPriceUsd: usd(p.markPriceUsd),
      costUsd: cost, valueUsd: value, pnlUsd: usd(p.pnlUsd) ?? (cost === null || value === null ? null : value - cost),
      status: p.claimable && !p.claimed ? 'claimable' : open ? 'open' : 'settled',
      url: eventId ? jup.jupUrl(eventId) : null,
    }
  }
}

/** When each winner quote was read, for the Feed's freshness rule (lib/sim/feed.ts). Winners only, so the stream doesn't resend every row each poll. */
function stamp(rows: Market[]): Market[] {
  const at = new Date().toISOString()
  return rows.map((m) => (m.kind === 'winner' ? { ...m, readAt: at } : m))
}

/** Jupiter positions carry no provider; the market id's shape says which venue it is. */
export function venueOf(marketId: string): 'kalshi' | 'polymarket' | null {
  if (marketId.startsWith('POLY-')) return 'polymarket'
  if (/^KX[A-Z0-9]/.test(marketId)) return 'kalshi'
  return null
}

/** Busiest open markets, with the moneyline and anything held always included. */
export function topMarkets(markets: Market[], held: ReadonlySet<string>): Market[] {
  const rank = (m: Market) => (held.has(m.id) ? 2 : m.kind === 'winner' ? 1 : 0)
  return markets
    .filter((m) => held.has(m.id) || (m.status === 'open' && m.yesPrice !== null))
    .sort((a, b) => rank(b) - rank(a) || (b.volume ?? 0) - (a.volume ?? 0))
    .slice(0, MAX_MARKETS_PER_VENUE)
}

export function worldTitle(m: world.WorldMarket): string {
  const n = m.name
  if (n.kind === 'total') return `${n.away.short} at ${n.home.short} over ${n.line}`
  return n.kind === 'spread' ? `${n.team.short} ${n.line! > 0 ? '+' : ''}${n.line}` : `${n.team.short} win`
}

function toWorldMarket(m: world.WorldMarket, g: Game, byTeam: boolean, old: Market | null, dated: boolean): Market {
  const gameId = g.id
  const n = m.name
  const pick = n.kind === 'total' ? 'over' as const : n.team.code === g.home.code ? 'home' as const : 'away' as const
  const created = world.knownCreatedAt(m)
  return {
    id: `world:${m.yesMint}`, venue: 'world', gameId, kind: m.name.kind, title: worldTitle(m),
    yesPrice: old?.yesPrice ?? null, noPrice: old?.noPrice ?? null, pricedAt: old?.pricedAt, priceBasis: 'last-trade',
    volume: null, openInterest: old?.openInterest ?? null, status: 'open', outcome: null, url: world.WORLD_URL, byTeam: byTeam && !dated,
    matched: dated ? 'listing date' : undefined,
    pick, line: n.line ?? undefined,
    listedAt: created === null ? undefined : new Date(created).toISOString(),
  }
}

function priceWorld(m: Market, f: world.Fill) {
  m.yesPrice = f.yesPrice
  m.noPrice = 1 - f.yesPrice
  m.pricedAt = new Date(f.at).toISOString()
}
