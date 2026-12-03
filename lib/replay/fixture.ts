// A recorded or scripted game. `pnpm fixture` writes the scripted one, `pnpm
// record` writes one from a real game. Validated on load.

import { z } from 'zod'

const side = z.enum(['yes', 'no'])
const team = z.object({ code: z.string(), name: z.string(), short: z.string() })
const scoreShape = z.object({
  home: z.number(), away: z.number(),
  clock: z.string().optional(), period: z.string().optional(), possession: z.enum(['home', 'away']).optional(),
})
const uint = z.string().regex(/^\d+$/)
const int = z.string().regex(/^-?\d+$/)

const game = z.object({
  id: z.string(), league: z.enum(['nfl', 'nba', 'nhl', 'epl']), home: team, away: team,
  startsAt: z.string(), startApprox: z.boolean().optional(),
  status: z.enum(['scheduled', 'live', 'final']), score: scoreShape.optional(),
  externalIds: z.object({
    jupiterEventIds: z.array(z.string()), kalshiSuffix: z.string().optional(), mentionedMarketIds: z.array(z.string()),
  }),
})

const market = z.object({
  id: z.string(), venue: z.enum(['mentioned', 'world', 'polymarket', 'kalshi']), gameId: z.string(),
  kind: z.enum(['word', 'winner', 'spread', 'total', 'prop']), title: z.string(),
  yesPrice: z.number().nullable(), noPrice: z.number().nullable(), volume: z.number().nullable(),
  status: z.enum(['open', 'closed', 'locked', 'resolved']), outcome: z.boolean().nullable(), url: z.string().nullable(),
  amm: z.object({
    marketId: uint, wordIndex: z.number().int(), yesQty: int, noQty: int, b: uint, feeBps: z.number(), rakeBps: z.number(),
  }).optional(),
  product: z.enum(['yesno', 'most', 'free-yesno', 'free-most']).optional(),
  pick: z.enum(['home', 'away', 'draw', 'over', 'under']).optional(),
  line: z.number().optional(),
})

const book = z.object({
  provider: z.string(), home: z.number().nullable(), away: z.number().nullable(), draw: z.number().nullable(),
  spread: z.number().nullable(), spreadHome: z.number().nullable(), total: z.number().nullable(), over: z.number().nullable(),
})
const info = z.object({
  id: z.string(), venue: z.string().optional(),
  injuries: z.array(z.object({ side: z.enum(['home', 'away']), name: z.string(), status: z.string(), at: z.string().optional() })),
  form: z.object({ home: z.string(), away: z.string() }).nullable(),
  records: z.object({ home: z.string().optional(), away: z.string().optional() }),
  series: z.string().optional(), book: book.nullable(),
})

/** A feed entry. `at` is only set for something that happened before the replay starts. */
const feedEvent = z.object({
  id: z.string(), at: z.string().optional(), kind: z.enum(['score', 'play', 'move', 'trade', 'news', 'injury', 'word', 'status']),
  source: z.enum(['mentioned', 'world', 'polymarket', 'kalshi', 'espn', 'news']),
  title: z.string(), detail: z.string().optional(), url: z.string().optional(), marketIds: z.array(z.string()).optional(),
  clock: z.string().optional(), score: z.tuple([z.number(), z.number()]).optional(), from: z.number().optional(), to: z.number().optional(),
  amount: z.number().optional(), tokens: z.boolean().optional(),
})

const holding = z.object({
  id: z.string(), marketId: z.string(), side, contracts: z.number().positive(), costUsd: z.number().nonnegative(),
})

const at = { t: z.number().nonnegative() }
const event = z.discriminatedUnion('type', [
  z.object({ ...at, type: z.literal('score'), gameId: z.string(), score: scoreShape, status: z.enum(['scheduled', 'live', 'final']) }),
  z.object({ ...at, type: z.literal('price'), marketId: z.string(), yes: z.number(), no: z.number().nullable() }),
  /** Absolute pool state (recordings). */
  z.object({ ...at, type: z.literal('amm'), marketId: z.string(), yesQty: int, noQty: int }),
  /** Another trader's buy (scripted): moves the pool by the AMM's own math. */
  z.object({ ...at, type: z.literal('flow'), marketId: z.string(), side, usd: z.number().positive() }),
  z.object({ ...at, type: z.literal('line'), gameId: z.string(), text: z.string(), clock: z.string().optional() }),
  z.object({ ...at, type: z.literal('lock'), marketId: z.string(), snippet: z.string().optional(), clock: z.string().optional() }),
  z.object({ ...at, type: z.literal('close'), marketId: z.string() }),
  z.object({ ...at, type: z.literal('resolve'), marketId: z.string(), outcome: z.boolean(), snippet: z.string().optional() }),
  z.object({ ...at, type: z.literal('feed'), gameId: z.string(), event: feedEvent, moment: z.boolean().optional() }),
  /** The scoreboard's win probability for the home side. */
  z.object({ ...at, type: z.literal('win'), gameId: z.string(), homeWin: z.number() }),
])

export const fixtureSchema = z.object({
  version: z.literal(1),
  title: z.string(),
  kind: z.enum(['scripted', 'recorded']),
  startIso: z.string(),
  durationMs: z.number().positive(),
  /** Where mock mode freezes. */
  mockAtMs: z.number().nonnegative(),
  focusGameId: z.string(),
  games: z.array(game),
  markets: z.array(market),
  holdings: z.array(holding),
  info: z.array(info).optional(),
  events: z.array(event),
}).superRefine((f, ctx) => {
  const games = new Set(f.games.map((g) => g.id))
  const markets = new Set(f.markets.map((m) => m.id))
  const bad = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (!games.has(f.focusGameId)) bad('focusGameId is not a game')
  for (const m of f.markets) if (!games.has(m.gameId)) bad(`${m.id}: unknown game ${m.gameId}`)
  for (const h of f.holdings) if (!markets.has(h.marketId)) bad(`${h.id}: unknown market ${h.marketId}`)
  f.events.forEach((e, i) => {
    if ('marketId' in e && !markets.has(e.marketId)) bad(`event ${i}: unknown market ${e.marketId}`)
    if ('gameId' in e && !games.has(e.gameId)) bad(`event ${i}: unknown game ${e.gameId}`)
    if (i > 0 && f.events[i - 1]!.t > e.t) bad(`event ${i}: out of order`)
  })
})

export type Fixture = z.infer<typeof fixtureSchema>
export type FixtureEvent = Fixture['events'][number]
