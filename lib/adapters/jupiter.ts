// SERVER-ONLY. Jupiter Prediction API: Polymarket games, markets, scores, and a
// Solana wallet's positions. Amounts are micro USD (1_000_000 = $1).
//
// Verified against the live API on 2026-11-30:
//  - Kalshi sports coverage is one event (a chess winner), so Kalshi markets come
//    from lib/adapters/kalshi.ts instead.
//  - A game's slug is away-home; beginAt is unix seconds as a string.
//  - For spreads, outcome -0 has `sportsLine` and -1 the opposite sign.
//  - Scores are "away-home" for US leagues and "home-away" for soccer (both
//    checked against the leagues' own scoreboards).

import { z } from 'zod'
import type { Game, GameScore, LeagueId, Market, MarketKind, Team } from '../model/types'
import { parsePolymarketSlug } from '../matching/match'
import { resolveTeam } from '../matching/teams'
import { env } from '../server/env'
import { getJson, RateGate } from '../server/http'

/** Keyless is 30 requests a minute, the free key 60. Stay just under. */
export const jupGate = new RateGate(env.jupKey ? 1_050 : 2_100)

const num = z.union([z.number(), z.string()]).transform(Number).pipe(z.number().finite())
const nullNum = z.union([z.number(), z.string()]).nullish().transform((v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
})

const marketSchema = z.looseObject({
  provider: z.string().nullish(),
  marketId: z.string(),
  status: z.string(),
  result: z.string().nullish(),
  title: z.string(),
  pricing: z.looseObject({
    buyYesPriceUsd: nullNum, sellYesPriceUsd: nullNum,
    buyNoPriceUsd: nullNum, sellNoPriceUsd: nullNum, volume: nullNum,
  }).nullish(),
  outcomes: z.array(z.string()).nullish(),
  sportsMarketType: z.string().nullish(),
  sportsLine: nullNum,
  clobTokenIds: z.array(z.string()).nullish(),
})

const eventSchema = z.looseObject({
  eventId: z.string(),
  isActive: z.boolean().nullish(),
  metadata: z.looseObject({ title: z.string(), slug: z.string().nullish() }),
  beginAt: z.union([z.string(), z.number()]).nullish(),
  markets: z.array(marketSchema).nullish(),
})
type JupEvent = z.infer<typeof eventSchema>
type JupMarket = z.infer<typeof marketSchema>

const get = <T>(path: string, schema: z.ZodType<T>) =>
  jupGate.run(() => getJson(`${env.jupUrl}${path}`, schema, { headers: env.jupKey ? { 'x-api-key': env.jupKey } : {} }))

export interface JupGame {
  eventId: string
  league: LeagueId
  away: Team
  home: Team
  startsAt: string
  winners: JupMarket[]
}

const unixIso = (v: string | number | null | undefined): string | null => {
  const n = Number(v)
  return Number.isFinite(n) && n > 1e9 ? new Date(n * 1000).toISOString() : null
}

function toGame(e: JupEvent): JupGame | null {
  const ref = e.metadata.slug ? parsePolymarketSlug(e.metadata.slug) : null
  const startsAt = unixIso(e.beginAt)
  if (!ref || !startsAt) return null
  return { eventId: e.eventId, ...ref, startsAt, winners: e.markets ?? [] }
}

/** A league's games with their moneylines. Futures and props pages are dropped. */
export async function fetchLeagueGames(league: LeagueId): Promise<JupGame[]> {
  const page = await get(
    `/events?category=sports&subcategory=${league}&provider=polymarket&includeMarkets=true&start=0&end=100`,
    z.looseObject({ data: z.array(eventSchema) }),
  )
  return page.data.map(toGame).filter((g): g is JupGame => g !== null)
}

/** Every market on one game (moneyline, spreads, totals, props). */
export async function fetchEventMarkets(eventId: string): Promise<JupMarket[]> {
  const e = await get(
    `/events/${encodeURIComponent(eventId)}?includeMarkets=true&includeAllMarkets=true`,
    z.union([eventSchema, z.object({ data: eventSchema }).transform((d) => d.data)]),
  )
  return e.markets ?? []
}

const KIND: Record<string, MarketKind> = { moneyline: 'winner', spreads: 'spread', totals: 'total' }

const price = (micro: number | null | undefined) => (micro && micro > 0 && micro < 1_000_000 ? micro / 1e6 : null)

/** Mid when both sides quote, otherwise whichever does. */
export function midPrice(buy: number | null | undefined, sell: number | null | undefined): number | null {
  const b = price(buy), s = price(sell)
  return b !== null && s !== null ? (b + s) / 2 : b ?? s
}

/** A one-sided or very wide book has no price worth calling a move. */
export function thinBook(buy: number | null | undefined, sell: number | null | undefined): boolean {
  const b = price(buy), s = price(sell)
  return b === null || s === null || Math.abs(b - s) > 0.08
}

export const jupUrl = (eventId: string) => `https://jup.ag/prediction/${encodeURIComponent(eventId)}`

/** Polymarket's token for this row's YES: rows are `<market>-0` and `<market>-1`, in outcome order. */
export const tokenId = (m: JupMarket): string | null => m.clobTokenIds?.[m.marketId.endsWith('-1') ? 1 : 0] ?? null

/** What a row's YES means in game terms. Undefined when its title doesn't plainly say. */
function pickOf(m: JupMarket, kind: MarketKind, g: Pick<Game, 'league' | 'home' | 'away'>): Market['pick'] {
  if (kind === 'total') return /^over\b/i.test(m.title) ? 'over' : /^under\b/i.test(m.title) ? 'under' : undefined
  if (kind !== 'winner' && kind !== 'spread') return undefined
  if (kind === 'winner' && /^draw/i.test(m.title)) return 'draw'
  const team = resolveTeam(g.league, m.title)
  return team?.code === g.home.code ? 'home' : team?.code === g.away.code ? 'away' : undefined
}

export function toMarket(m: JupMarket, g: Pick<Game, 'id' | 'league' | 'home' | 'away'>, eventId: string): Market {
  const gameId = g.id
  const kind = KIND[m.sportsMarketType ?? ''] ?? 'prop'
  const second = m.marketId.endsWith('-1')
  let title = m.title
  let line: number | undefined
  if (kind === 'winner') title = /^draw/i.test(m.title) ? 'Draw' : `${m.title} win`
  if (m.sportsMarketType && !KIND[m.sportsMarketType]) title = `${m.title}${/\d/.test(m.title) || m.sportsLine === null ? '' : ` ${m.sportsLine}`} (${m.sportsMarketType.replace(/^soccer_/, '').replace(/_/g, ' ')})`
  if (kind === 'total' && m.sportsLine !== null && !/\d/.test(m.title)) title = `${m.title} ${m.sportsLine}`
  if (kind === 'spread' && m.sportsLine !== null) {
    line = second ? -m.sportsLine : m.sportsLine
    title = `${m.title} ${line > 0 ? '+' : ''}${line}`
  }
  if (kind === 'total' && m.sportsLine !== null) line = m.sportsLine
  const yes = midPrice(m.pricing?.buyYesPriceUsd, m.pricing?.sellYesPriceUsd)
  const result = m.result === 'yes' ? true : m.result === 'no' ? false : null
  return {
    id: `polymarket:${m.marketId}`, venue: 'polymarket', gameId, kind, title,
    yesPrice: result === null ? yes : result ? 1 : 0,
    noPrice: result !== null ? (result ? 0 : 1) : midPrice(m.pricing?.buyNoPriceUsd, m.pricing?.sellNoPriceUsd),
    volume: m.pricing?.volume ?? null,
    status: result !== null ? 'resolved' : m.status === 'open' ? 'open' : 'closed',
    outcome: result,
    url: jupUrl(eventId), pick: pickOf(m, kind, g), line,
    thin: thinBook(m.pricing?.buyYesPriceUsd, m.pricing?.sellYesPriceUsd) || undefined,
  }
}

const scoreRow = z.looseObject({
  eventId: z.string(),
  leagueAbbreviation: z.string().nullish(), homeTeam: z.string().nullish(), awayTeam: z.string().nullish(),
  score: z.string().nullish(), period: z.string().nullish(), elapsed: z.string().nullish(),
  live: z.boolean().nullish(), ended: z.boolean().nullish(),
})

export interface JupScore {
  eventId: string
  status: 'scheduled' | 'live' | 'final'
  score: GameScore | null
}

export function parseScore(r: z.infer<typeof scoreRow>): JupScore {
  const m = /^(\d+)-(\d+)$/.exec(r.score?.trim() ?? '')
  const soccer = r.leagueAbbreviation === 'epl'
  return {
    eventId: r.eventId,
    status: r.ended ? 'final' : r.live ? 'live' : 'scheduled',
    score: m ? {
      away: Number(soccer ? m[2] : m[1]), home: Number(soccer ? m[1] : m[2]),
      period: r.period || undefined, clock: r.elapsed || undefined,
    } : null,
  }
}

export async function fetchScores(eventIds: string[]): Promise<JupScore[]> {
  if (!eventIds.length) return []
  const ids = eventIds.slice(0, 100).map(encodeURIComponent).join(',')
  const res = await get(`/events/scores?eventIds=${ids}`, z.looseObject({ data: z.array(scoreRow) }))
  return res.data.map(parseScore)
}

const positionSchema = z.looseObject({
  pubkey: z.string(),
  marketId: z.string(),
  isYes: z.boolean(),
  contracts: nullNum, contractsDecimal: nullNum,
  avgPriceUsd: nullNum, totalCostUsd: num, valueUsd: nullNum, markPriceUsd: nullNum, pnlUsd: nullNum,
  claimable: z.boolean().nullish(), claimed: z.boolean().nullish(),
  eventMetadata: z.looseObject({ eventId: z.string().nullish(), title: z.string().nullish(), category: z.string().nullish(), beginAt: z.union([z.string(), z.number()]).nullish() }).nullish(),
  marketMetadata: z.looseObject({ title: z.string().nullish(), status: z.string().nullish(), result: z.string().nullish() }).nullish(),
})
export type JupPosition = z.infer<typeof positionSchema>

export async function fetchPositions(wallet: string): Promise<JupPosition[]> {
  const out: JupPosition[] = []
  for (let start = 0; start < 200; start += 100) {
    const page = await get(
      `/positions?ownerPubkey=${wallet}&start=${start}&end=${start + 100}`,
      z.looseObject({ data: z.array(positionSchema), pagination: z.looseObject({ hasNext: z.boolean().nullish() }).nullish() }),
    )
    out.push(...page.data)
    if (!page.pagination?.hasNext) break
  }
  return out
}

// ── Trading ──────────────────────────────────────────────
// Jupiter builds each order as an unsigned transaction; the wallet signs it in
// the browser and POST /execute sends it. A built order only opens an order
// account: Jupiter's keepers fill it on Polymarket after that.

export const JUP_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

/** Jupiter refused, with its own reason ("Insufficient funds", "Minimum order is $5"). */
export class JupRefused extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'JupRefused'
  }
}

const builtSchema = z.looseObject({
  transaction: z.string().min(1),
  execution: z.looseObject({ context: z.record(z.string(), z.unknown()) }).nullish(),
  order: z.looseObject({
    orderPubkey: z.string().nullish(),
    positionPubkey: z.string().nullish(),
    contractsDecimal: z.string().nullish(),
    contractsMicro: z.string().nullish(),
    orderCostUsd: nullNum, estimatedTotalFeeUsd: nullNum, payoutUsd: nullNum,
    maxBuyPriceUsd: nullNum, minSellPriceUsd: nullNum,
  }),
})

/** A built order, in dollars. Unknown figures stay null. */
export interface BuiltOrder {
  transaction: string
  context: Record<string, unknown> | null
  orderPubkey: string | null
  contracts: number | null
  costUsd: number | null
  feeUsd: number | null
  payoutUsd: number | null
  /** Highest fill price for a buy, lowest for a sell. */
  limitUsd: number | null
}

function toBuilt(b: z.infer<typeof builtSchema>): BuiltOrder {
  const o = b.order
  const micro = (v: number | null | undefined) => (v === null || v === undefined ? null : v / 1e6)
  const contracts = o.contractsDecimal ? Number(o.contractsDecimal) : o.contractsMicro ? Number(o.contractsMicro) / 1e6 : null
  return {
    transaction: b.transaction,
    context: b.execution?.context ?? null,
    orderPubkey: o.orderPubkey ?? null,
    contracts: contracts !== null && Number.isFinite(contracts) ? contracts : null,
    costUsd: micro(o.orderCostUsd), feeUsd: micro(o.estimatedTotalFeeUsd), payoutUsd: micro(o.payoutUsd),
    limitUsd: micro(o.maxBuyPriceUsd ?? o.minSellPriceUsd),
  }
}

/** Trading calls skip the polling gate: someone is waiting on them. */
async function send<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${env.jupUrl}${path}`, {
      method,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(env.jupKey ? { 'x-api-key': env.jupKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000), cache: 'no-store',
    })
  } catch {
    throw new JupRefused('Jupiter isn’t reachable right now, try again', 502)
  }
  let json: unknown = null
  try { json = await res.json() } catch { /* an HTML error page */ }
  if (!res.ok) {
    const message = (json as { message?: unknown } | null)?.message
    throw new JupRefused(typeof message === 'string' && message.length < 200 ? message : `Jupiter answered ${res.status}`, res.status)
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new JupRefused('Jupiter’s answer changed shape, so this order wasn’t built', 502)
  return parsed.data
}

/** Buy `usdMicro` of YES or NO on one Polymarket row, paid in USDC. */
export const buildBuy = async (owner: string, marketId: string, isYes: boolean, usdMicro: number) =>
  toBuilt(await send('POST', '/orders', {
    ownerPubkey: owner, marketId, isYes, isBuy: true, depositAmount: String(usdMicro), depositMint: JUP_USDC,
  }, builtSchema))

/** Sell every contract of one position. */
export const buildClose = async (owner: string, positionPubkey: string) =>
  toBuilt(await send('DELETE', `/positions/${encodeURIComponent(positionPubkey)}`, { ownerPubkey: owner }, builtSchema))

export const executeOrder = (signedTransaction: string, context: Record<string, unknown> | null) =>
  send('POST', '/execute', { signedTransaction, ...(context ? { context } : {}) },
    z.looseObject({ status: z.string(), signature: z.string().nullish(), error: z.string().nullish() }))

export const orderStatus = (orderPubkey: string) =>
  send('GET', `/orders/status/${encodeURIComponent(orderPubkey)}`, undefined, z.looseObject({ status: z.string() }))
