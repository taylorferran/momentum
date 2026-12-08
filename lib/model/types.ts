// The shapes the browser sees. Client-safe: no server imports.

export type Venue = 'world' | 'polymarket' | 'kalshi'
export type LeagueId = 'nfl' | 'nba' | 'nhl' | 'epl'
export type DataMode = 'live' | 'replay' | 'mock'

/** Display order: the Solana venues, then Kalshi. */
export const VENUES: readonly Venue[] = ['world', 'polymarket', 'kalshi']
export const VENUE_LABEL: Record<Venue, string> = {
  world: 'World',
  kalshi: 'Kalshi',
  polymarket: 'Polymarket',
}

export interface Team {
  code: string
  name: string
  short: string
}

export interface GameScore {
  home: number
  away: number
  clock?: string
  period?: string
  possession?: 'home' | 'away'
}

/** Price of each result, 0..1. Null where the venue has no quote; draw only in soccer. */
export interface Odds { home: number | null; away: number | null; draw: number | null }

export interface Game {
  /** league-ETdate-away-home, e.g. nfl-2026-12-06-kc-buf */
  id: string
  league: LeagueId
  home: Team
  away: Team
  startsAt: string
  /** The start is derived from a market's expiry, not a published kickoff. */
  startApprox?: boolean
  status: 'scheduled' | 'live' | 'final'
  score?: GameScore
  /** Where it's on TV, as the league's scoreboard lists it. */
  tv?: string[]
  /** Home side's chance, 0..1, from the scoreboard's model while the game is on. */
  homeWin?: number
  /** Sources with markets on this game. World is listed when it names either team. */
  venues?: Venue[]
  /** The demo game (lib/server/demo.ts): kept off the front page, reached from /demo-market. */
  demo?: boolean
  /** Each venue's price for each result, from the slate lists (no game page needed). */
  odds?: Partial<Record<Venue, Odds>>
  externalIds: {
    jupiterEventIds: string[]
    kalshiSuffix?: string
  }
}

export type MarketKind = 'winner' | 'spread' | 'total' | 'prop'

export interface Market {
  /** `${venue}:${native id}` */
  id: string
  venue: Venue
  gameId: string
  kind: MarketKind
  title: string
  /** 0..1 price of YES, or null when there is no quote. */
  yesPrice: number | null
  /** Null when the venue has no separate NO side for this row. */
  noPrice: number | null
  volume: number | null
  /** `closed`: no more trading, not settled yet. */
  status: 'open' | 'closed' | 'resolved'
  /** Resolved Yes/No markets only. */
  outcome: boolean | null
  url: string | null
  /** Where `yesPrice` comes from when it isn't a live quote. */
  priceBasis?: 'quote' | 'last-trade'
  /** ISO time of the last trade, when the price is one. */
  pricedAt?: string
  /** ISO time this server last read the quote (winner markets of a watched game): the Feed counts a price only while it is fresh. */
  readAt?: string
  /** The source names a team but not the game: shown apart, never as this game's market. */
  byTeam?: boolean
  /** How it was tied to this game when the source doesn't name it. */
  matched?: 'listing date'
  /** No real two-sided price: never reported as a move. */
  thin?: boolean
  /** When the source listed it: tells two same-named team markets apart. */
  listedAt?: string
  openInterest?: number | null
  /** What YES means in game terms, when the source says: lets one bet be compared across sources. */
  pick?: 'home' | 'away' | 'draw' | 'over' | 'under'
  line?: number
  /** Price at a fixed point, for "+6¢ since tip-off". */
  base?: { price: number; at: string }
}

/** One entry in a game's live feed. */
export interface FeedEvent {
  id: string
  gameId: string
  at: string
  kind: 'score' | 'play' | 'move' | 'trade' | 'news' | 'injury' | 'status'
  source: Venue | 'espn' | 'news'
  title: string
  detail?: string
  url?: string
  /** Markets this is about. */
  marketIds?: string[]
  clock?: string
  /** away, home */
  score?: [number, number]
  from?: number
  to?: number
  /** Dollars. */
  amount?: number
}

/** A slice of one price line. Sliced so a new point resends one slice, not the whole line. */
export interface SeriesPart {
  id: string
  /** A market id, `pnl:<game>` or `win:<game>`. */
  key: string
  gameId: string
  n: number
  /** [unix seconds, value] */
  pts: [number, number][]
}

export interface Injury {
  side: 'home' | 'away'
  name: string
  status: string
  at?: string
}

/** A sportsbook's line, with its margin removed. */
export interface BookLine {
  provider: string
  home: number | null
  away: number | null
  draw: number | null
  /** Home handicap (-4.5: home favoured by 4.5). */
  spread: number | null
  spreadHome: number | null
  total: number | null
  over: number | null
}

export interface GameInfo {
  id: string
  venue?: string
  injuries: Injury[]
  form: { home: string; away: string } | null
  records: { home?: string; away?: string }
  series?: string
  book: BookLine | null
}

export interface Headline {
  title: string
  url: string
  source: string
  at: string
}

export interface UnifiedPosition {
  id: string
  venue: Venue
  /** Null: not matched to a game, shown under Other. */
  gameId: string | null
  marketId: string
  marketTitle: string
  /** Context line when the market title alone doesn't say (an event name). */
  subtitle?: string
  side: 'yes' | 'no'
  contracts: number
  avgPriceUsd: number | null
  markPriceUsd: number | null
  /** Null when the source can't say what was paid. Never guessed. */
  costUsd: number | null
  valueUsd: number | null
  pnlUsd: number | null
  status: 'open' | 'settled' | 'claimable'
  url: string | null
  priceBasis?: 'quote' | 'last-trade'
  /** Why this sits where it does, when that isn't certain ("Matched by team"). */
  note?: string
}

export interface SourceStatus {
  id: string
  label: string
  state: 'ok' | 'off' | 'error' | 'loading'
  detail?: string
}

export interface ReplayStatus {
  title: string
  kind: 'scripted' | 'recorded'
  t: number
  duration: number
  playing: boolean
  speed: number
  gameId: string
}

export interface Meta {
  mode: DataMode
  serverTime: string
  /** Wallet whose positions are shown. */
  wallet: string | null
  walletKind: 'connected' | 'viewing' | 'demo' | 'none'
  sources: SourceStatus[]
  replay: ReplayStatus | null
  /** Live data is running and this recorded game can be watched instead. */
  demo?: { gameId: string; title: string }
  /** The venues this deployment shows, in display order. */
  venues: Venue[]
}

export interface Records {
  games: Record<string, Game>
  markets: Record<string, Market>
  positions: Record<string, UnifiedPosition>
  events: Record<string, FeedEvent>
  series: Record<string, SeriesPart>
  info: Record<string, GameInfo>
}

export interface ViewState extends Records {
  meta: Meta
}

export type RecordKey = keyof Records
export const RECORD_KEYS: readonly RecordKey[] = [
  'games', 'markets', 'positions', 'events', 'series', 'info',
]

export interface Patch {
  meta?: Meta
  set: Partial<{ [K in RecordKey]: Records[K] }>
  del: Partial<Record<RecordKey, string[]>>
}

export const emptyRecords = (): Records => ({
  games: {}, markets: {}, positions: {}, events: {}, series: {}, info: {},
})
