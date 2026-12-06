// SERVER-ONLY. Live mode: one poller per source, shared by every viewer, running
// only while somebody is watching. Pollers fill caches; compose() turns caches
// into a viewer's state. Nothing here talks to a browser.

import { z } from 'zod'
import overridesJson from '../../config/match-overrides.json'
import type {
  FeedEvent, Game, LeagueId, Market, Records, SourceStatus, Team, TranscriptLine, UnifiedPosition, Venue, WordState,
} from '../model/types'
import { emptyRecords } from '../model/types'
import { winnerOdds } from '../model/odds'
import { displayWord, msToClock, shortWallet } from '../model/format'
import { exposure } from '../model/exposure'
import { SeriesBuf } from '../model/series'
import { etDate, findGame, gameId, parseKalshiTicker, parseTitle } from '../matching/match'
import { homeFirst, LEAGUES } from '../matching/teams'
import { gameFor, tokenFor } from '../matching/listed'
import { MarketStatus, type UsdcMarketAccount } from '../amm/sdk'
import { estimateSellReturn, impliedYesPrice, redeemPayoutBaseUnits } from '../amm/math'
import { USDC } from '../amm/config'
import * as jup from '../adapters/jupiter'
import * as kalshi from '../adapters/kalshi'
import * as world from '../adapters/world'
import * as mentioned from '../adapters/mentioned'
import * as espn from '../adapters/espn'
import * as news from '../adapters/news'
import { fetchHistory } from '../adapters/polymarket'
import { GameExtras } from './extras'
import { GoalWatch, SOURCE_LABEL, type GoalTarget, type ScoreSeen } from './goals'
import { env } from './env'

const overrides = z.record(z.string(), z.string()).parse(overridesJson)

const SEC = 1000
const LINGER_MS = 20 * SEC
const WINDOW_BACK_MS = 12 * 3600 * SEC
const WINDOW_AHEAD_MS = 8 * 24 * 3600 * SEC
const GAME_MAX_MS = 5 * 3600 * SEC
const MAX_MARKETS_PER_VENUE = 60
const MAX_FOCUS = 20
const MAX_WALLETS = 25
const DUST = 10_000n
/** World lists a game about eight days ahead; anything older is for an earlier one. */
const WORLD_LISTED_MS = 9 * 24 * 3600 * SEC
/** Fills read per refresh of a game, so the public RPC is never swamped. */
const MAX_PRICED = 24
/** Traded World markets whose recent fills are read for the feed and the price line. */
const MAX_FILLS = 6
/** Price lines per game whose history is fetched from Polymarket. */
const MAX_HISTORY = 12
const HISTORY_S = 30 * 3600
const CHAT_KEPT = 30
const WORDS_AHEAD_MS = 4 * 24 * 3600 * SEC
const MAX_SLATE_WORDS = 6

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
  extras: GameExtras
  /** Polymarket market id -> its outcome token. */
  tokens: Map<string, string>
  historyAt: Map<string, number>
  detailAt: number
  squads: { side: 'home' | 'away'; players: espn.Player[] }[] | null
  release: (() => void)[]
}

interface Feed {
  refs: number
  abort: AbortController
  snapshot: Extract<mentioned.FeedMessage, { type: 'snapshot' }> | null
  lines: { id: number; text: string; startMs: number }[]
}

interface Wallet {
  refs: number
  session: string | null
  mentioned: mentioned.MentionedPosition[] | null
  jupiter: jup.JupPosition[] | null
  majority: { marketId: string; p: mentioned.MajorityPosition }[]
  free: mentioned.FreePosition[]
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
  private summaries: mentioned.MentionedSummary[] = []
  private majority: mentioned.MajoritySummary[] = []
  private free: mentioned.FreeSummary[] = []
  /** `maj:<id>` / `free:<id>` -> game id */
  private otherGame = new Map<string, string>()
  private worldMarkets: world.WorldMarket[] = []
  private worldByMint = new Map<string, world.WorldMarket>()
  private worldMints = new Set<string>()
  private accounts = new Map<string, UsdcMarketAccount>()
  private proofs = new Map<string, mentioned.MentionedProof[]>()
  private proofsAt = new Map<string, number>()
  private scores = new Map<string, jup.JupScore>()
  private games = new Map<string, Game>()
  private espnGames = new Map<string, espn.EspnGame>()
  private boardAt = new Map<string, number>()
  /** Scores and results across the slate, for the front page. */
  private slateEvents: FeedEvent[] = []
  private marketGame = new Map<string, string>()
  private focus = new Map<string, Focus>()
  private feeds = new Map<string, Feed>()
  private wallets = new Map<string, Wallet>()
  private sources = new Map<string, SourceStatus>()
  private slate: Loop[]
  /** The fast goal path (goals.ts): on only where asked for (the bot), so the app doesn't double every request. */
  readonly goals: GoalWatch | null

  constructor(opts: { goals?: boolean } = {}) {
    this.goals = opts.goals ? new GoalWatch(() => this.goalTargets()) : null
    this.goals?.onScore((s) => this.scored(s))
    this.slate = [
      new Loop(() => this.pollJupGames(), env.jupKey ? 45 * SEC : 120 * SEC),
      new Loop(() => this.pollWorldCatalog(), 30 * SEC),
      new Loop(() => this.pollScores(), 10 * SEC),
      new Loop(() => this.pollBoards(), 10 * SEC),
    ]
    if (env.showMentioned) {
      this.slate.push(new Loop(() => this.pollMentionedList(), 10 * SEC), new Loop(() => this.pollMentionedOther(), 20 * SEC))
      this.source('mentioned', 'Mentioned markets', 'loading')
    }
    if (env.showKalshi) this.slate.push(new Loop(() => this.pollKalshiGames(), 30 * SEC))
    this.source('polymarket', 'Polymarket markets', 'loading')
    this.source('world', 'World markets', 'loading', 'Reading World from Solana. The first load takes about 30 seconds')
    if (env.showKalshi) this.source('kalshi', 'Kalshi markets', 'loading')
    this.source('scores', 'Scores', 'loading')
    if (env.showEspn) this.source('espn', 'Plays, injuries and TV (ESPN)', 'loading')
    if (env.showNews) this.source('news', 'Headlines (Google News)', 'off', 'Starts on a game page')
    if (env.mentionedKey && env.showMentioned) this.source('feed', 'Live transcript', 'off', 'Starts when a market is being transcribed')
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

  private pollMentionedList = () => this.track(this.sources, 'mentioned', 'Mentioned markets', async () => {
    this.summaries = await mentioned.fetchMarkets()
    this.rebuild()
  })

  private pollMentionedOther = () => this.track(this.sources, 'mentioned-other', 'Mentioned most-said and free markets', async () => {
    const [majority, free] = await Promise.all([mentioned.fetchMajority(), mentioned.fetchFree()])
    this.majority = majority
    this.free = free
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
      if (!g || g.status === 'final') continue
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
  drillGoal(gameId: string, side: 'home' | 'away'): ScoreSeen | null {
    if (!this.goals || !this.focus.has(gameId)) return null
    const was = this.goals.score(gameId) ?? { home: 0, away: 0 }
    if (!this.goals.score(gameId)) this.goals.seen(gameId, 0, 0, 'drill')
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
    this.marketGame.clear()

    for (const list of this.jupGames.values()) {
      for (const j of list) {
        const id = gameId(j.league, j.startsAt, j.away, j.home)
        const g = games.get(id) ?? {
          id, league: j.league, away: j.away, home: j.home, startsAt: j.startsAt, status: 'scheduled' as const,
          externalIds: { jupiterEventIds: [], mentionedMarketIds: [] },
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
            status: 'scheduled', externalIds: { jupiterEventIds: [], mentionedMarketIds: [] },
          }
          games.set(id, g)
        }
        if (!g) continue
        g.externalIds.kalshiSuffix = k.ref.suffix
        const odds = winnerOdds(k.markets.map((m) => kalshi.toMarket(m, g)))
        if (odds) g.odds = { ...g.odds, kalshi: odds }
      }
    }

    const place = (key: string, m: { title: string; category?: string | null; startsAt: string | null; open: boolean }): Game | null => {
      const forced = overrides[key]
      if (forced) return games.get(forced) ?? null
      if (!m.startsAt) return null
      // The category names the league; without one, only a title that fits exactly one league counts.
      const own = LEAGUES.find((l) => l === m.category || (l === 'epl' && m.category === 'football'))
      const fits = (own ? [own] : LEAGUES)
        .filter((l) => env.leagues.includes(l))
        .flatMap((league) => {
          const teams = parseTitle(league, m.title)
          return teams ? [{ league, teams }] : []
        })
      if (fits.length !== 1) return null
      const { league, teams } = fits[0]!
      const found = findGame(games.values(), { league, teams, startsAt: m.startsAt })
      // Mentioned can list a game before the others do. "A @ B" and soccer's "A vs B" say who hosts.
      if (found || !m.open || !(m.title.includes('@') || homeFirst(league))) return found
      const [away, home] = homeFirst(league) ? [teams[1], teams[0]] : teams
      const id = gameId(league, m.startsAt, away, home)
      const g = games.get(id) ?? {
        id, league, away, home, startsAt: m.startsAt, status: 'scheduled' as const,
        externalIds: { jupiterEventIds: [], mentionedMarketIds: [] },
      }
      games.set(id, g)
      return g
    }
    const unix = (v: string | null | undefined) => (Number(v) > 0 ? new Date(Number(v) * 1000).toISOString() : null)

    for (const s of this.summaries) {
      const g = place(`mentioned:${s.marketId}`, {
        title: s.title, category: s.category, startsAt: s.eventStartTime ?? unix(s.locksAt), open: s.status !== MarketStatus.Resolved,
      })
      if (!g) continue
      g.externalIds.mentionedMarketIds.push(s.marketId)
      this.marketGame.set(s.marketId, g.id)
    }
    this.otherGame.clear()
    for (const m of this.majority) {
      const g = place(`maj:${m.marketId}`, { title: m.title, category: m.category, startsAt: m.eventStartTime ?? unix(m.lockTs), open: m.status === 0 })
      if (g) this.otherGame.set(`maj:${m.marketId}`, g.id)
    }
    for (const m of this.free) {
      const g = place(`free:${m.id}`, { title: m.title, category: m.category, startsAt: m.event_start_time ?? m.lock_time ?? null, open: m.status === 'open' })
      if (g) this.otherGame.set(`free:${m.id}`, g.id)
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
    const withOther = new Set(this.otherGame.values())
    const worldTeams = new Set(this.worldMarkets.flatMap((m) => m.name.kind === 'total'
      ? [`${m.name.league}:${m.name.away.code}@${m.name.home.code}`] : [`${m.name.league}:${m.name.team.code}`]))
    for (const g of games.values()) {
      const on: Venue[] = []
      if (g.externalIds.mentionedMarketIds.length || withOther.has(g.id)) on.push('mentioned')
      if (worldTeams.has(`${g.league}:${g.away.code}@${g.home.code}`) || worldTeams.has(`${g.league}:${g.home.code}`) || worldTeams.has(`${g.league}:${g.away.code}`)) on.push('world')
      if (g.externalIds.jupiterEventIds.length) on.push('polymarket')
      if (g.externalIds.kalshiSuffix) on.push('kalshi')
      g.venues = on
    }
    this.games = games
    this.syncFeeds()
    this.version++
  }

  // ── One game ───────────────────────────────────────────

  watchGame(id: string): () => void {
    let f = this.focus.get(id)
    if (!f) {
      if (this.focus.size >= MAX_FOCUS) return () => undefined
      const focus: Focus = {
        refs: 0, polymarket: [], kalshi: [], world: [], worldLoop: null, extras: new GameExtras(id),
        tokens: new Map(), historyAt: new Map(), detailAt: 0, squads: null, release: [],
      }
      focus.worldLoop = new Loop(() => this.pollFocusWorld(id, focus), 45 * SEC)
      const loops = [
        new Loop(() => this.pollFocusPolymarket(id, focus), 10 * SEC),
        focus.worldLoop,
        new Loop(() => this.pollFocusDetail(id, focus), 8 * SEC),
        new Loop(() => this.pollFocusHistory(id, focus), 30 * SEC),
        new Loop(() => this.pollFocusNews(id, focus), 300 * SEC),
        ...(env.showKalshi ? [new Loop(() => this.pollFocusKalshi(id, focus), 8 * SEC)] : []),
        ...(env.showMentioned ? [
          new Loop(() => this.pollFocusMentioned(id, focus), 3 * SEC),
          new Loop(() => this.pollFocusSocial(id, focus), 12 * SEC),
        ] : []),
      ]
      focus.release = loops.map((l) => l.acquire())
      this.focus.set(id, focus)
      f = focus
    }
    f.refs++
    this.goals?.start()
    this.syncFeeds()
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
        this.syncFeeds()
      }, LINGER_MS)
    }
  }

  private pollFocusPolymarket = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g?.externalIds.jupiterEventIds.length) return
    await this.track(this.sources, 'polymarket', 'Polymarket markets', async () => {
      const out: Market[] = []
      for (const e of g.externalIds.jupiterEventIds) {
        for (const m of await jup.fetchEventMarkets(e)) {
          const row = jup.toMarket(m, g, e)
          out.push(row)
          const token = jup.tokenId(m)
          if (token) f.tokens.set(row.id, token)
        }
      }
      f.polymarket = out
      this.observe(g, f, out)
    })
  }

  private pollFocusKalshi = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    const suffix = g?.externalIds.kalshiSuffix
    if (!g || !suffix) return
    await this.track(this.sources, 'kalshi', 'Kalshi markets', async () => {
      f.kalshi = (await kalshi.fetchGameMarkets(g.league, suffix)).map((m) => kalshi.toMarket(m, g))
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

  /** Lines drawn for everyone on a game: the result, the words, and the busiest lines. */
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
    for (const m of markets) f.extras.observe(m, g, keys.has(m.id) || held.has(m.id) || (m.venue === 'mentioned' && m.product === 'yesno'))
  }

  private wordMarkets(g: Game): Market[] {
    const out = emptyRecords()
    this.addOther(out, g)
    for (const id of g.externalIds.mentionedMarketIds) this.addWords(out, g, id)
    return Object.values(out.markets)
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

  /** Where each price came from: Polymarket's own history, and Mentioned's trades. */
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
    for (const marketId of g.externalIds.mentionedMarketIds) {
      if (f.historyAt.has(`m:${marketId}`)) continue
      f.historyAt.set(`m:${marketId}`, now)
      try {
        for (const w of await mentioned.fetchChart(marketId)) {
          f.extras.backfill(`mentioned:${marketId}:${w.wordIndex}`, g, w.history.map((h): [number, number] => [h.t, h.p]))
        }
      } catch { f.historyAt.delete(`m:${marketId}`) }
      this.version++
    }
  }

  /** Who is trading, and the game chat. Names are the ones Mentioned shows publicly. */
  private pollFocusSocial = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g) return
    const who = (name: string | null | undefined, wallet: string) => name || shortWallet(wallet)
    const chats: mentioned.Chat[] = []
    await this.track(this.sources, 'social', 'Mentioned trades and chat', async () => {
      for (const marketId of g.externalIds.mentionedMarketIds) {
        const summary = this.summaries.find((s) => s.marketId === marketId)
        const acct = this.accounts.get(marketId)
        for (const t of await mentioned.fetchTrades(marketId)) {
          const word = acct?.words[t.wordIndex]?.label ?? summary?.words[t.wordIndex]?.label
          if (!word) continue
          f.extras.add({
            id: `trade:${t.signature}:${t.wordIndex}`, at: new Date(t.blockTime).toISOString(), kind: 'trade', source: 'mentioned',
            title: `${who(t.username, t.trader)} ${t.isBuy ? 'bought' : 'sold'} ${t.direction === 'YES' ? 'Yes' : 'No'} on “${displayWord(word)}”`,
            amount: t.cost / USDC, marketIds: [`mentioned:${marketId}:${t.wordIndex}`], to: t.impliedPrice,
          })
        }
        chats.push(...await mentioned.fetchChat(`paid_${marketId}`))
      }
      for (const m of this.majority) {
        if (this.otherGame.get(`maj:${m.marketId}`) !== id) continue
        for (const b of await mentioned.fetchPicks(m.marketId)) {
          const w = m.words.find((x) => x.word === b.word)
          f.extras.add({
            id: `trade:${b.signature}:${b.word}`, at: new Date(b.blockTime).toISOString(), kind: 'trade', source: 'mentioned',
            title: `${who(b.username, b.owner)} picked “${displayWord(b.word ?? 'a word')}” as most said`, amount: b.cost / USDC,
            marketIds: w ? [`mentioned:maj:${m.marketId}:${w.wordHash}`] : undefined,
          })
        }
        chats.push(...await mentioned.fetchChat(`paidmaj_${m.marketId}`))
      }
      for (const m of this.free) {
        if (this.otherGame.get(`free:${m.id}`) !== id) continue
        for (const t of await mentioned.fetchFreeTrades(m.id)) {
          const w = m.words_prices?.find((x) => x.word === t.word)
          f.extras.add({
            id: `trade:free:${t.id}`, at: new Date(t.created_at).toISOString(), kind: 'trade', source: 'mentioned', tokens: true,
            title: `${who(t.username, t.wallet)} ${t.action === 'buy' ? 'bought' : 'sold'} ${t.side === 'YES' ? 'Yes' : 'No'} on “${displayWord(t.word)}”`,
            amount: t.cost, marketIds: w ? [`mentioned:free:${m.id}:${w.word_id}`] : undefined,
          })
        }
        chats.push(...await mentioned.fetchChat(`custom_${m.id}`))
      }
      f.extras.chat = chats.sort((a, b) => a.id - b.id).slice(-CHAT_KEPT).map((c) => ({
        id: `chat:${c.id}`, gameId: id, name: who(c.username, c.wallet), text: c.message, at: new Date(c.created_at).toISOString(),
      }))
    })
  }

  /** Headlines for the game and each word, squads, and how words fared before. */
  private pollFocusNews = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g) return
    const words = this.wordMarkets(g)
    const yesno = words.filter((m) => m.product === 'yesno' || m.product === 'free-yesno')
    const e = this.espnOf(g)
    if (env.showEspn && e && !f.squads) {
      f.squads = await Promise.all([
        espn.fetchRoster(g.league, e.homeId).then((players) => ({ side: 'home' as const, players })),
        espn.fetchRoster(g.league, e.awayId).then((players) => ({ side: 'away' as const, players })),
      ]).catch(() => null)
    }
    const labels = [...new Set(yesno.map((m) => m.title))]
    const past = labels.length ? await mentioned.fetchWordHistory(labels).catch(() => null) : null
    const resolved = this.summaries.filter((s) => s.status === MarketStatus.Resolved
      && (s.category === g.league || (g.league === 'epl' && s.category === 'football')))
    const outcomes = resolved.flatMap((s) => s.words.map((w) => w.outcome)).filter((o) => o !== null)
    // One market says nothing about the next.
    const rate = resolved.length > 1 && outcomes.length ? { said: outcomes.filter(Boolean).length, total: outcomes.length, markets: resolved.length } : undefined
    const injured = (name: string, side: 'home' | 'away') => f.extras.detail?.injuries.find((i) => i.side === side && i.name === name)?.status ?? null
    for (const m of yesno) {
      const had = f.extras.intel.get(m.id)
      const hit = f.squads ? espn.findPlayer(m.title, f.squads) : null
      f.extras.intel.set(m.id, {
        id: m.id, gameId: id, label: m.title, headlines: had?.headlines ?? [], rate,
        player: hit ? { name: hit.name, team: g[hit.side].name, status: injured(hit.name, hit.side) } : undefined,
        past: past?.[m.title.trim().toLowerCase()],
      })
    }
    this.version++
    if (!env.showNews) return
    await this.track(this.sources, 'news', 'Headlines (Google News)', async () => {
      const sport = { nfl: 'NFL', nba: 'NBA', nhl: 'NHL', epl: 'Premier League' }[g.league]
      const team = (t: Team) => ({ names: [...new Set(g.league === 'epl' ? [t.name, t.short] : [t.short, t.name])] })
      f.extras.setHeadlines(await news.gameHeadlines(team(g.home), team(g.away), sport), yesno)
      this.version++
      for (const label of labels.slice(0, 12)) {
        const rows = yesno.filter((m) => m.title === label)
        const player = f.extras.intel.get(rows[0]!.id)?.player
        const list = (await news.wordHeadlines(label, team(g.home), team(g.away), !!player)).slice(0, 6)
        for (const m of rows) {
          const i = f.extras.intel.get(m.id)
          if (i) f.extras.intel.set(m.id, { ...i, headlines: list })
        }
        for (const h of list.slice(0, 2)) f.extras.addNews(h, yesno)
        this.version++
      }
      return `${f.extras.news.length} headlines on this game`
    })
  }

  private pollFocusMentioned = async (id: string, f: Focus) => {
    const g = this.games.get(id)
    if (!g?.externalIds.mentionedMarketIds.length) return
    await this.track(this.sources, 'mentioned', 'Mentioned markets', async () => {
      for (const marketId of g.externalIds.mentionedMarketIds) {
        const account = await mentioned.fetchMarketAccount(marketId)
        if (!account) continue
        this.accounts.set(marketId, account)
        const resolved = account.words.some((w) => w.outcome !== null)
        if (resolved && Date.now() - (this.proofsAt.get(marketId) ?? 0) > 30 * SEC) {
          this.proofsAt.set(marketId, Date.now())
          this.proofs.set(marketId, await mentioned.fetchProofs(marketId))
        }
        const out = emptyRecords()
        this.addWords(out, g, marketId)
        this.observe(g, f, Object.values(out.markets))
        for (const w of Object.values(out.words)) f.extras.seeWord(w, g)
      }
    })
  }

  /** Follow the lock stream of every Mentioned market on a watched, unfinished game. */
  private syncFeeds() {
    if (!env.mentionedKey) return
    const want = new Set<string>()
    for (const id of this.focus.keys()) {
      const g = this.games.get(id)
      if (g && g.status !== 'final') for (const m of g.externalIds.mentionedMarketIds) want.add(m)
    }
    for (const [marketId, feed] of this.feeds) {
      if (!want.has(marketId)) { feed.abort.abort(); this.feeds.delete(marketId) }
    }
    for (const marketId of want) {
      if (this.feeds.has(marketId)) continue
      const feed: Feed = { refs: 1, abort: new AbortController(), snapshot: null, lines: [] }
      this.feeds.set(marketId, feed)
      void mentioned.followFeed(marketId, feed.abort.signal, (m) => {
        if (m.type === 'snapshot') {
          feed.snapshot = m
          feed.lines = m.lines
        } else if (!feed.lines.some((l) => l.id === m.id)) {
          feed.lines = [...feed.lines, m].slice(-30)
        }
        this.version++
      }, (state, detail) => {
        if (feed.abort.signal.aborted) return
        this.source('feed', 'Live transcript', state, detail)
      })
    }
  }

  // ── One wallet ─────────────────────────────────────────

  watchWallet(address: string, session: string | null): () => void {
    let w = this.wallets.get(address)
    if (!w) {
      if (this.wallets.size >= MAX_WALLETS) return () => undefined
      const wallet: Wallet = {
        refs: 0, session: null, mentioned: null, majority: [], free: [], jupiter: null, world: null, worldOther: 0, pnl: new Map(),
        loops: [], release: [], sources: new Map(),
      }
      wallet.loops = [
        new Loop(() => this.track(wallet.sources, 'pos-jupiter', 'Polymarket positions', async () => {
          wallet.jupiter = await jup.fetchPositions(address)
          const hidden = wallet.jupiter.filter((p) => !venueOf(p.marketId) || !this.showJup(p)).length
          return hidden ? `${hidden} not on sports, left out` : undefined
        }), 10 * SEC),
        ...(env.showMentioned ? [
          new Loop(() => this.track(wallet.sources, 'pos-mentioned', 'Mentioned positions', async () => {
            wallet.mentioned = await mentioned.fetchPositions(address, wallet.session)
          }), 6 * SEC),
          new Loop(() => this.track(wallet.sources, 'pos-mentioned-other', 'Mentioned most-said and free positions', async () => {
            const ids = [...this.otherGame.keys()].filter((k) => k.startsWith('maj:')).map((k) => k.slice(4))
            const [free, ...maj] = await Promise.all([
              mentioned.fetchFreePositions(address),
              ...ids.map(async (id) => (await mentioned.fetchMajorityPositions(id, address)).map((p) => ({ marketId: id, p }))),
            ])
            wallet.free = free
            wallet.majority = maj.flat()
          }), 20 * SEC),
        ] : []),
        // Last, so a fresh catalog can poke it.
        new Loop(() => this.track(wallet.sources, 'pos-world', 'World positions', () => this.pollWorldPositions(address, wallet)), 30 * SEC),
      ]
      const sample = new Loop(async () => this.samplePnl(wallet), 10 * SEC)
      wallet.release = [...wallet.loops, sample].map((l) => l.acquire())
      this.wallets.set(address, wallet)
      w = wallet
    }
    w.refs++
    if (session) w.session = session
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
      // The front page shows the next few games' words; everything else waits for the game page.
      const soon = [...this.games.values()]
        .filter((x) => x.status !== 'final' && x.venues?.includes('mentioned') && Date.parse(x.startsAt) < Date.now() + WORDS_AHEAD_MS)
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(0, MAX_SLATE_WORDS)
      for (const x of soon) {
        this.addOther(out, x)
        for (const marketId of x.externalIds.mentionedMarketIds) this.addWords(out, x, marketId)
      }
    }
    if (g) {
      const f = this.focus.get(g.id)
      const heldIds = new Set(Object.values(out.positions).map((p) => p.marketId))
      for (const m of topMarkets(f?.polymarket ?? [], heldIds)) out.markets[m.id] = m
      for (const m of topMarkets(f?.kalshi ?? [], heldIds)) out.markets[m.id] = m
      for (const m of f?.world ?? []) out.markets[m.id] = m
      this.addOther(out, g)
      for (const marketId of g.externalIds.mentionedMarketIds) this.addWords(out, g, marketId)
      if (f) {
        for (const [id, m] of Object.entries(out.markets)) {
          const base = f.extras.base(id)
          if (base) out.markets[id] = { ...m, base }
        }
        const keys = this.charted(f)
        for (const id of heldIds) keys.add(id)
        for (const m of Object.values(out.markets)) if (m.product === 'yesno') keys.add(m.id)
        f.extras.write(out, keys)
      }
      for (const part of held?.pnl.get(g.id)?.parts() ?? []) out.series[part.id] = part
    }
    return out
  }

  /** Mentioned's other products on this game: read here, played on Mentioned. */
  private addOther(out: Records, g: Game) {
    for (const m of this.majority) {
      if (this.otherGame.get(`maj:${m.marketId}`) !== g.id) continue
      const url = mentioned.majorityUrl(m)
      for (const w of m.words) {
        const id = `mentioned:maj:${m.marketId}:${w.wordHash}`
        out.markets[id] = {
          id, venue: 'mentioned', gameId: g.id, kind: 'word', product: 'most', title: w.word ?? 'Unnamed word',
          yesPrice: w.oddsPct / 100, noPrice: null, priceBasis: 'share-of-picks',
          volume: (w.units * Number(m.unitPrice)) / USDC,
          status: m.status === 0 ? (m.lockTs && Number(m.lockTs) * 1000 <= Date.now() ? 'closed' : 'open') : 'resolved',
          outcome: null, url,
        }
      }
    }
    for (const m of this.free) {
      if (this.otherGame.get(`free:${m.id}`) !== g.id) continue
      const most = m.market_type === 'majority'
      const open = m.status === 'open' && !(m.lock_time && Date.parse(m.lock_time) <= Date.now())
      for (const w of m.words_prices ?? []) {
        const id = `mentioned:free:${m.id}:${w.word_id}`
        out.markets[id] = {
          id, venue: 'mentioned', gameId: g.id, kind: 'word', product: most ? 'free-most' : 'free-yesno', title: w.word,
          yesPrice: w.yes_price, noPrice: most ? null : w.no_price, priceBasis: most ? 'share-of-picks' : 'quote', volume: null,
          status: w.resolved_outcome !== null ? 'resolved' : open ? 'open' : 'closed', outcome: w.resolved_outcome, url: mentioned.freeUrl(m.slug),
        }
      }
    }
  }

  private addWords(out: Records, g: Game, marketId: string) {
    const summary = this.summaries.find((s) => s.marketId === marketId)
    const acct = this.accounts.get(marketId)
    if (!summary && !acct) return
    const url = mentioned.mentionedUrl({ slug: summary?.slug, marketId })
    const n = acct?.numWords ?? summary!.words.length
    for (let i = 0; i < n; i++) {
      const w = acct?.words[i]
      const s = summary?.words[i]
      const yes = acct && w ? impliedYesPrice(w, acct.liquidityParamB) : s?.yesPrice ?? null
      const outcome = w ? w.outcome : s?.outcome ?? null
      const marketOpen = acct
        ? acct.status === MarketStatus.Open && (acct.locksAt === 0n || Number(acct.locksAt) * 1000 > Date.now())
        : summary!.status === MarketStatus.Open && Number(summary!.locksAt) * 1000 > Date.now()
      const id = `mentioned:${marketId}:${i}`
      out.markets[id] = {
        id, venue: 'mentioned', gameId: g.id, kind: 'word', product: 'yesno', title: w?.label ?? s!.label,
        yesPrice: outcome === null ? yes : outcome ? 1 : 0,
        noPrice: outcome === null ? (yes === null ? null : 1 - yes) : outcome ? 0 : 1,
        volume: null,
        status: outcome !== null ? 'resolved' : w?.locked ? 'locked' : marketOpen ? 'open' : 'closed',
        outcome, url,
        amm: acct && w ? {
          marketId, wordIndex: i, yesQty: String(w.yesQuantity), noQty: String(w.noQuantity),
          b: String(acct.liquidityParamB), feeBps: acct.tradeFeeBps, rakeBps: acct.redeemRakeBps,
        } : undefined,
      }
      out.words[id] = this.wordState(g.id, marketId, i, w?.label ?? s!.label, outcome, !!w?.locked)
    }
    const feed = this.feeds.get(marketId)
    for (const l of feed?.lines ?? []) {
      const line: TranscriptLine = { id: `${marketId}:${l.id}`, gameId: g.id, seq: l.id, text: l.text, clock: msToClock(l.startMs) }
      out.lines[line.id] = line
    }
  }

  private wordState(gameId: string, marketId: string, index: number, label: string, outcome: boolean | null, locked: boolean): WordState {
    const id = `mentioned:${marketId}:${index}`
    const fw = this.feeds.get(marketId)?.snapshot?.words.find((x) => x.wordIndex === index)
    const threshold = fw?.threshold ?? 1
    const heard = !!fw && fw.confident >= threshold
    const proof = this.proofs.get(marketId)?.find((p) => p.word.trim().toLowerCase() === label.trim().toLowerCase())
    const status = outcome === true ? 'said' : outcome === false ? 'not_said' : locked ? 'locked' : heard ? 'heard' : 'waiting'
    const showHit = status !== 'waiting' && status !== 'not_said'
    return {
      id, gameId, marketId: id, label, status, count: fw?.count ?? 0, threshold,
      clock: !showHit ? undefined
        : fw?.hit ? msToClock(fw.hit.offsetMs)
        : proof?.vodSeconds != null ? msToClock(proof.vodSeconds * 1000) : undefined,
      lockedAt: showHit ? fw?.hit?.at : undefined,
      snippet: showHit ? proof?.quote ?? fw?.hit?.snippet : undefined,
    }
  }

  private *positions(w: Wallet): Generator<UnifiedPosition> {
    for (const p of w.mentioned ?? []) yield* this.mentionedPositions(p)
    for (const p of w.jupiter ?? []) {
      const venue = venueOf(p.marketId)
      if (venue && this.showJup(p)) yield this.jupPosition(p, venue)
    }
    yield* w.world ?? []
    for (const { marketId, p } of w.majority) {
      const m = this.majority.find((x) => x.marketId === marketId)
      const units = Number(p.units)
      const gid = this.otherGame.get(`maj:${marketId}`)
      if (!m || !gid || !(units > 0)) continue
      const cost = (units * Number(m.unitPrice)) / USDC
      yield {
        id: `mentioned:maj:${marketId}:${p.wordHash}`, venue: 'mentioned', gameId: gid, marketId: `mentioned:maj:${marketId}:${p.wordHash}`,
        marketTitle: displayWord(p.word ?? 'Your word'), subtitle: m.title, side: 'yes', contracts: units, product: 'most',
        // A shared pot has no price until it ends.
        avgPriceUsd: null, markPriceUsd: null, costUsd: cost, valueUsd: null, pnlUsd: null,
        status: m.status === 0 ? 'open' : 'settled', url: mentioned.majorityUrl(m),
      }
    }
    for (const p of w.free) {
      const gid = this.otherGame.get(`free:${p.market_id}`)
      if (!gid || p.market_status !== 'open') continue
      const board = this.free.find((m) => m.id === p.market_id)?.words_prices?.find((x) => x.word_id === p.word_id)
      for (const [side, shares] of [['yes', p.yes_shares], ['no', p.no_shares]] as const) {
        if (shares < 0.01) continue
        const mark = board ? (side === 'yes' ? board.yes_price : board.no_price) : null
        yield {
          id: `mentioned:free:${p.market_id}:${p.word_id}:${side}`, venue: 'mentioned', gameId: gid,
          marketId: `mentioned:free:${p.market_id}:${p.word_id}`, marketTitle: displayWord(p.word), subtitle: p.market_title,
          side, contracts: shares, tokens: true, product: p.market_type === 'majority' ? 'free-most' : 'free-yesno',
          avgPriceUsd: null, markPriceUsd: p.market_type === 'majority' ? null : mark, costUsd: null, valueUsd: null, pnlUsd: null,
          status: 'open', url: mentioned.freeUrl(p.market_slug),
        }
      }
    }
  }

  private kalshiGame(ref: NonNullable<ReturnType<typeof parseKalshiTicker>>): Game | null {
    const forced = overrides[`kalshi:${ref.suffix}`]
    if (forced) return this.games.get(forced) ?? null
    return findGame(this.games.values(), { league: ref.league, teams: [ref.away, ref.home], date: ref.date })
  }

  private *mentionedPositions(p: mentioned.MentionedPosition): Generator<UnifiedPosition> {
    const gid = this.marketGame.get(p.marketId) ?? null
    const acct = this.accounts.get(p.marketId)
    const acctWord = acct?.words[p.wordIndex]
    const outcome = acctWord ? acctWord.outcome : p.outcome
    const yes = BigInt(p.yesShares), no = BigInt(p.noShares)
    const both = yes >= DUST && no >= DUST
    const marketId = `mentioned:${p.marketId}:${p.wordIndex}`
    const word = this.wordState(gid ?? '', p.marketId, p.wordIndex, p.wordLabel, outcome, !!acctWord?.locked)
    for (const [side, shares] of [['yes', yes], ['no', no]] as const) {
      if (shares < DUST) continue
      const won = outcome === null ? null : outcome === (side === 'yes')
      // Old losing tickets aren't part of tonight; winnings still owed are.
      if (!gid && won === false) continue
      let value: number | null
      if (acct && acctWord) {
        value = Number(won === null
          ? estimateSellReturn(acctWord, acct.liquidityParamB, side === 'yes' ? 'YES' : 'NO', shares)
          : won ? redeemPayoutBaseUnits(shares, acct.redeemRakeBps) : 0n) / USDC
      } else {
        // The API's figure covers both sides together, so it only splits when one is held.
        value = both ? null : Number(p.estValueUsdc) / USDC
      }
      const cost = both ? null : Number(p.costBasisUsdc) / USDC
      const contracts = Number(shares) / USDC
      const yesPrice = acct && acctWord ? impliedYesPrice(acctWord, acct.liquidityParamB) : p.yesPrice
      yield {
        id: `mentioned:${p.marketId}:${p.wordIndex}:${side}`, venue: 'mentioned', gameId: gid, marketId,
        marketTitle: displayWord(p.wordLabel), subtitle: p.marketTitle, word: p.wordLabel, side, contracts,
        avgPriceUsd: cost === null ? null : cost / contracts,
        markPriceUsd: won === null ? (side === 'yes' ? yesPrice : 1 - yesPrice) : won ? 1 : 0,
        costUsd: cost, valueUsd: value, pnlUsd: cost === null || value === null ? null : value - cost,
        status: won === null ? (word.status === 'locked' ? 'locked' : 'open')
          : won && p.marketStatus === MarketStatus.Resolved ? 'claimable' : 'settled',
        lockedAt: word.lockedAt, lockSnippet: word.snippet,
        url: `${env.mentionedUrl}/market/${p.marketId}`,
      }
    }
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
