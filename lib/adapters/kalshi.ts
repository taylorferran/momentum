// SERVER-ONLY. Kalshi's public market data API: every game, spread and total
// with live prices, no key. It reads markets only; positions held as Solana
// tokens come from DFlow (lib/adapters/dflow.ts) or Jupiter.

import { z } from 'zod'
import type { Game, LeagueId, Market, MarketKind } from '../model/types'
import { parseKalshiTicker, type KalshiRef } from '../matching/match'
import { resolveTeam } from '../matching/teams'
import { env } from '../server/env'
import { getJson, RateGate } from '../server/http'

// Kalshi answers 429 to bursts of a few a second.
const gate = new RateGate(350)

const dollars = z.string().nullish().transform((v) => {
  const n = v ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
})

const marketSchema = z.looseObject({
  ticker: z.string(),
  title: z.string(),
  yes_sub_title: z.string().nullish(),
  yes_bid_dollars: dollars, yes_ask_dollars: dollars, no_bid_dollars: dollars, no_ask_dollars: dollars,
  volume_fp: dollars,
  status: z.string(),
  result: z.string().nullish(),
  expected_expiration_time: z.string().nullish(),
  floor_strike: z.number().nullish(),
})
type KalshiMarket = z.infer<typeof marketSchema>

const eventSchema = z.looseObject({
  event_ticker: z.string(),
  title: z.string(),
  markets: z.array(marketSchema).nullish(),
})

export interface KalshiGame {
  ref: KalshiRef
  eventTicker: string
  /** Kalshi publishes an expected expiry three hours after the scheduled start. */
  startsAtApprox: string | null
  markets: KalshiMarket[]
}

const get = <T>(path: string, schema: z.ZodType<T>) => gate.run(() => getJson(`${env.kalshiUrl}${path}`, schema))

const EXPIRY_AFTER_START_MS = 3 * 3600_000

export async function fetchLeagueGames(league: LeagueId): Promise<KalshiGame[]> {
  const series = `KX${league.toUpperCase()}GAME`
  const res = await get(
    `/events?series_ticker=${series}&status=open&with_nested_markets=true&limit=100`,
    z.looseObject({ events: z.array(eventSchema) }),
  )
  const out: KalshiGame[] = []
  for (const e of res.events) {
    const ref = parseKalshiTicker(e.event_ticker)
    if (!ref) continue
    const exp = Date.parse(e.markets?.[0]?.expected_expiration_time ?? '')
    out.push({
      ref, eventTicker: e.event_ticker, markets: e.markets ?? [],
      startsAtApprox: Number.isFinite(exp) ? new Date(exp - EXPIRY_AFTER_START_MS).toISOString() : null,
    })
  }
  return out
}

/** Moneyline, spread and total markets of one game. A missing series is empty, not an error. */
export async function fetchGameMarkets(league: LeagueId, suffix: string): Promise<KalshiMarket[]> {
  const L = league.toUpperCase()
  const pages = await Promise.all((['GAME', 'SPREAD', 'TOTAL'] as const).map(async (s) => {
    const res = await get(
      `/markets?event_ticker=KX${L}${s}-${suffix}&limit=100`,
      z.looseObject({ markets: z.array(marketSchema) }),
    )
    return res.markets
  }))
  return pages.flat()
}

/** Only the winner markets of one game: one request, for the fast goal watch. */
export async function fetchWinners(league: LeagueId, suffix: string): Promise<KalshiMarket[]> {
  const res = await get(`/markets?event_ticker=KX${league.toUpperCase()}GAME-${suffix}&limit=100`, z.looseObject({ markets: z.array(marketSchema) }))
  return res.markets
}

const kindOf = (ticker: string): MarketKind =>
  /GAME-/.test(ticker) ? 'winner' : /SPREAD-/.test(ticker) ? 'spread' : /TOTAL-/.test(ticker) ? 'total' : 'prop'

const mid = (bid: number | null, ask: number | null) => {
  const b = bid !== null && bid > 0 ? bid : null
  const a = ask !== null && ask > 0 && ask < 1 ? ask : null
  return a !== null && b !== null ? (a + b) / 2 : a ?? b
}

/** Kalshi's site blocks plain deep links by event ticker; the series page always resolves. */
export const kalshiUrl = (ticker: string) =>
  `https://kalshi.com/markets/${ticker.split('-')[0]!.toLowerCase()}`

/**
 * Which side and line a market is, from Kalshi's own words: "Kansas City wins",
 * "Tie", "Los Angeles R wins by over 16.5 points" (that team at -16.5), "Over
 * 23.5 points". Undefined when the team doesn't resolve to this game's.
 */
function sideOf(m: KalshiMarket, kind: MarketKind, g: Pick<Game, 'league' | 'home' | 'away'>): Pick<Market, 'pick' | 'line'> {
  if (kind === 'total') return m.floor_strike != null ? { pick: 'over', line: m.floor_strike } : {}
  if (kind === 'winner' && /-TIE$/.test(m.ticker)) return { pick: 'draw' }
  if (kind !== 'winner' && kind !== 'spread') return {}
  const team = resolveTeam(g.league, (m.yes_sub_title ?? '').replace(/\s+wins\b.*$/i, ''))
  const pick = team?.code === g.home.code ? 'home' as const : team?.code === g.away.code ? 'away' as const : undefined
  if (!pick) return {}
  if (kind === 'winner') return { pick }
  return m.floor_strike != null ? { pick, line: -m.floor_strike } : {}
}

export function toMarket(m: KalshiMarket, g: Pick<Game, 'id' | 'league' | 'home' | 'away'>): Market {
  const result = m.result === 'yes' ? true : m.result === 'no' ? false : null
  const yes = mid(m.yes_bid_dollars, m.yes_ask_dollars)
  const kind = kindOf(m.ticker)
  const side = sideOf(m, kind, g)
  const team = side.pick === 'home' || side.pick === 'away' ? g[side.pick] : null
  const title = kind === 'winner' && side.pick === 'draw' ? 'Draw'
    : kind === 'winner' && team ? `${team.name} win`
    : kind === 'spread' && team && side.line !== undefined ? `${team.name} ${side.line > 0 ? '+' : ''}${side.line}`
    : kind === 'total' && side.line !== undefined ? `Over ${side.line}`
    : m.title.replace(/\?$/, '').replace(/^Full Game:\s*/i, '').replace(/^over/, 'Over')
  return {
    id: `kalshi:${m.ticker}`, venue: 'kalshi', gameId: g.id, kind, title,
    yesPrice: result === null ? yes : result ? 1 : 0,
    noPrice: result === null ? mid(m.no_bid_dollars, m.no_ask_dollars) : result ? 0 : 1,
    volume: m.volume_fp,
    status: result !== null ? 'resolved' : m.status === 'active' ? 'open' : 'closed',
    outcome: result,
    url: kalshiUrl(m.ticker),
    ...side,
  }
}
