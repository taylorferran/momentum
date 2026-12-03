// The shapes the browser sees. Client-safe: no server imports.

export type Venue = 'mentioned' | 'world' | 'polymarket' | 'kalshi'
export type LeagueId = 'nfl' | 'nba' | 'nhl' | 'epl'
export type DataMode = 'live' | 'replay' | 'mock'

/** Display order. Mentioned first, then the Solana venues. */
export const VENUES: readonly Venue[] = ['mentioned', 'world', 'polymarket', 'kalshi']
export const VENUE_LABEL: Record<Venue, string> = {
  mentioned: 'Mentioned',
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
  /** Each venue's price for each result, from the slate lists (no game page needed). */
  odds?: Partial<Record<Venue, Odds>>
  externalIds: {
    jupiterEventIds: string[]
    kalshiSuffix?: string
    mentionedMarketIds: string[]
  }
}

/** Which Mentioned product a word row belongs to. Only `yesno` trades in this app. */
export type MentionedProduct = 'yesno' | 'most' | 'free-yesno' | 'free-most'

export type MarketKind = 'word' | 'winner' | 'spread' | 'total' | 'prop'

/** LMSR pool behind a Mentioned word. Base units (1e6) as decimal strings. */
export interface AmmPool {
  marketId: string
  wordIndex: number
  yesQty: string
  noQty: string
  b: string
  feeBps: number
  rakeBps: number
}

export interface Market {
  /** `${venue}:${native id}`; words are `mentioned:${marketId}:${wordIndex}` */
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
  /** `closed`: no more trading, not settled yet. `locked`: the word has been said. */
  status: 'open' | 'closed' | 'locked' | 'resolved'
  /** Resolved Yes/No markets only. */
  outcome: boolean | null
  url: string | null
  amm?: AmmPool
  product?: MentionedProduct
  /** Where `yesPrice` comes from when it isn't a live quote. */
  priceBasis?: 'quote' | 'last-trade' | 'share-of-picks'
  /** ISO time of the last trade, when the price is one. */
  pricedAt?: string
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
  kind: 'score' | 'play' | 'move' | 'trade' | 'news' | 'injury' | 'word' | 'status'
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
  /** Dollars, or play tokens when `tokens`. */
  amount?: number
  tokens?: boolean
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

/** What's known about one Mentioned word before and during a game. */
export interface WordIntel {
  id: string
  gameId: string
  label: string
  headlines: Headline[]
  player?: { name: string; team: string; status: string | null }
  past?: { said: number; total: number; recent: boolean[] }
  /** How often any word landed in this league's recent Yes/No markets. */
  rate?: { said: number; total: number; markets: number }
}

export interface ChatMessage {
  id: string
  gameId: string
  name: string
  text: string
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
  word?: string
  contracts: number
  avgPriceUsd: number | null
  markPriceUsd: number | null
  /** Null when the source can't say what was paid. Never guessed. */
  costUsd: number | null
  valueUsd: number | null
  pnlUsd: number | null
  status: 'open' | 'locked' | 'settled' | 'claimable'
  lockedAt?: string
  lockSnippet?: string
  url: string | null
  product?: MentionedProduct
  /** Play tokens: shown, never added to a dollar total. */
  tokens?: boolean
  priceBasis?: 'quote' | 'last-trade'
  /** Why this sits where it does, when that isn't certain ("Matched by team"). */
  note?: string
}

export type WordStatus = 'waiting' | 'heard' | 'locked' | 'said' | 'not_said'

/** Where one tracked word stands in the broadcast. */
export interface WordState {
  id: string
  gameId: string
  /** The word's Market id. */
  marketId: string
  label: string
  status: WordStatus
  count: number
  threshold: number
  /** Broadcast or game clock label ("Q4 8:12", "1:04:22"). */
  clock?: string
  lockedAt?: string
  snippet?: string
}

export interface TranscriptLine {
  id: string
  gameId: string
  seq: number
  text: string
  clock?: string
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
  words: Record<string, WordState>
  lines: Record<string, TranscriptLine>
  events: Record<string, FeedEvent>
  series: Record<string, SeriesPart>
  info: Record<string, GameInfo>
  intel: Record<string, WordIntel>
  chat: Record<string, ChatMessage>
}

export interface ViewState extends Records {
  meta: Meta
}

export type RecordKey = keyof Records
export const RECORD_KEYS: readonly RecordKey[] = [
  'games', 'markets', 'positions', 'words', 'lines', 'events', 'series', 'info', 'intel', 'chat',
]

export interface Patch {
  meta?: Meta
  set: Partial<{ [K in RecordKey]: Records[K] }>
  del: Partial<Record<RecordKey, string[]>>
}

export const emptyRecords = (): Records => ({
  games: {}, markets: {}, positions: {}, words: {}, lines: {}, events: {}, series: {}, info: {}, intel: {}, chat: {},
})
