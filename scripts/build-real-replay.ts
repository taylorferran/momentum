// Writes a replay fixture from a REAL finished game: ESPN's timed plays, and each
// result's minute prices from Polymarket (its CLOB history) and Kalshi (its
// candlesticks). Nothing in it is invented except the paper positions, which the UI
// labels. Reads only.
//
//   pnpm replay:real                                  Spurs v Arsenal, 2026-12-06
//   pnpm replay:real <league> <date> <away> <home> <polymarket-slug> <kalshi-event>
//
// World keeps no price history for a settled game, so it isn't in a replay.

import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

process.env.DATA_MODE = 'live'
const [LEAGUE_ARG, DATE_ARG, AWAY_ARG, HOME_ARG, SLUG_ARG, KALSHI_ARG] = process.argv.slice(2)
const LEAGUE = (LEAGUE_ARG ?? 'epl') as 'epl' | 'nfl'
const DATE = DATE_ARG ?? '2026-12-06'
const AWAY = AWAY_ARG ?? 'ars', HOME = HOME_ARG ?? 'tot'
const SLUG = SLUG_ARG ?? 'epl-tot-ars-2026-12-06'
const KALSHI_EVENT = KALSHI_ARG ?? 'KXEPLGAME-26DEC06TOTARS'
const KALSHI_URL = 'https://api.elections.kalshi.com/trade-api/v2'
const LEAD_MS = 12 * 60_000
const TAIL_MS = 3 * 60_000

const gammaSchema = z.array(z.looseObject({
  markets: z.array(z.looseObject({
    conditionId: z.string(), sportsMarketType: z.string().nullish(), groupItemTitle: z.string().nullish(),
    outcomes: z.string(), clobTokenIds: z.string(), volume: z.union([z.string(), z.number()]).nullish().transform((v) => Number(v) || 0),
  })),
})).min(1)
const kalshiMarkets = z.looseObject({
  markets: z.array(z.looseObject({ ticker: z.string(), yes_sub_title: z.string().nullish(), result: z.string().nullish(), volume_fp: z.coerce.number().nullish() })),
})
const dollars = z.object({ close_dollars: z.coerce.number().nullish() }).nullish()
const candles = z.looseObject({
  candlesticks: z.array(z.looseObject({ end_period_ts: z.number(), yes_bid: dollars, yes_ask: dollars, price: dollars })),
})

async function main() {
  const espn = await import('../lib/adapters/espn')
  const { fetchHistory } = await import('../lib/adapters/polymarket')
  const { getJson } = await import('../lib/server/http')
  const { fixtureSchema } = await import('../lib/replay/fixture')
  const { teamByCode, resolveTeam } = await import('../lib/matching/teams')
  const { gameId } = await import('../lib/matching/match')
  const { valueAt } = await import('../lib/model/series')
  const { markers } = await import('../lib/model/markers')
  type Event = import('../lib/replay/fixture').FixtureEvent
  type Fx = import('../lib/replay/fixture').Fixture
  type Pick = 'home' | 'away' | 'draw'

  const board = (await espn.fetchScoreboard(LEAGUE, DATE)).find((g) => g.away.code === AWAY && g.home.code === HOME)
  if (!board) throw new Error('Game not on the scoreboard')
  const detail = await espn.fetchDetail(board)
  const home = teamByCode(LEAGUE, HOME)!, away = teamByCode(LEAGUE, AWAY)!
  const id = gameId(LEAGUE, board.startsAt, away, home)
  const plays = detail.plays
  const kick = Date.parse(plays[0]!.at)
  const end = Date.parse(plays.at(-1)!.at)
  const start = kick - LEAD_MS
  const durationMs = end - start + TAIL_MS
  const T = (ms: number) => Math.max(0, Math.round(ms - start))
  const fs = plays.at(-1)!
  const result: Pick = fs.home > fs.away ? 'home' : fs.home < fs.away ? 'away' : 'draw'
  const events: Event[] = []
  const markets: Fx['markets'] = []
  const title = (p: Pick, short: boolean) => (p === 'draw' ? 'Draw' : `${short ? (p === 'home' ? home : away).short : (p === 'home' ? home : away).name} win`)
  const lines: Partial<Record<Pick, [number, number][]>> = {}

  const add = (key: string, venue: 'polymarket' | 'kalshi', pick: Pick, hist: [number, number][], volume: number, url: string) => {
    const first = valueAt(hist, start / 1000)
    if (first === null) return console.warn(`  no price for ${key} at the start`)
    markets.push({
      id: key, venue, gameId: id, kind: 'winner', title: title(pick, venue === 'polymarket'), yesPrice: first,
      noPrice: venue === 'kalshi' ? Math.round((1 - first) * 1000) / 1000 : null, volume: Math.round(volume),
      status: 'open', outcome: null, url, pick,
    })
    let last = first
    for (const [t, p] of hist) {
      if (t * 1000 <= start || t * 1000 > end + TAIL_MS || p === last) continue
      events.push({ t: T(t * 1000), type: 'price', marketId: key, yes: p, no: venue === 'kalshi' ? Math.round((1 - p) * 1000) / 1000 : null })
      last = p
    }
    events.push({ t: T(end + 60_000), type: 'resolve', marketId: key, outcome: pick === result })
    if (venue === 'polymarket') lines[pick] = hist
  }
  const pickOf = (name: string): Pick | null => {
    if (/^draw/i.test(name) || /^tie$/i.test(name)) return 'draw'
    const t = resolveTeam(LEAGUE, name)
    return t?.code === HOME ? 'home' : t?.code === AWAY ? 'away' : null
  }

  // ── Polymarket ────────────────────────────────────────
  const gamma = await getJson(`https://gamma-api.polymarket.com/events?slug=${SLUG}`, gammaSchema)
  for (const m of gamma[0]!.markets.filter((x) => x.sportsMarketType === 'moneyline')) {
    const pick = pickOf(m.groupItemTitle ?? '')
    if (!pick) continue
    const yesToken = z.array(z.string()).parse(JSON.parse(m.clobTokenIds))[0]!
    const hist = await fetchHistory(yesToken, Math.floor((start - 3600_000) / 1000), Math.floor((end + TAIL_MS) / 1000))
    add(`polymarket:${m.conditionId.slice(0, 18)}-0`, 'polymarket', pick, hist, m.volume, `https://polymarket.com/event/${SLUG}`)
  }

  // ── Kalshi ────────────────────────────────────────────
  const series = KALSHI_EVENT.split('-')[0]!
  const ks = await getJson(`${KALSHI_URL}/markets?event_ticker=${KALSHI_EVENT}`, kalshiMarkets)
  for (const m of ks.markets) {
    const pick = /-TIE$/.test(m.ticker) ? 'draw' as const : pickOf(m.yes_sub_title ?? '')
    if (!pick) continue
    const c = await getJson(`${KALSHI_URL}/series/${series}/markets/${m.ticker}/candlesticks?start_ts=${Math.floor((start - 3600_000) / 1000)}&end_ts=${Math.floor((end + TAIL_MS) / 1000)}&period_interval=1`, candles)
    // The midpoint of the book, as the live adapter reads it; the last trade where one side is empty.
    const hist = c.candlesticks.flatMap((k): [number, number][] => {
      const bid = k.yes_bid?.close_dollars, ask = k.yes_ask?.close_dollars
      const p = bid != null && ask != null && ask > 0 ? (bid + ask) / 2 : k.price?.close_dollars
      return p != null && p > 0 && p < 1 ? [[k.end_period_ts, Math.round(p * 1000) / 1000]] : []
    })
    add(`kalshi:${m.ticker}`, 'kalshi', pick, hist, m.volume_fp ?? 0, `https://kalshi.com/markets/${series.toLowerCase()}`)
  }

  // ── The game ──────────────────────────────────────────
  let shown = ''
  for (const p of plays) {
    const t = T(Date.parse(p.at))
    const score = { home: p.home, away: p.away, ...(p.clock ? { clock: p.clock } : {}) }
    const key = JSON.stringify(score)
    if (key !== shown) events.push({ t, type: 'score', gameId: id, score, status: 'live' })
    shown = key
    if (p.homeWin !== null) events.push({ t, type: 'win', gameId: id, homeWin: p.homeWin })
  }
  events.push({ t: T(end + 2_000), type: 'score', gameId: id, score: { home: fs.home, away: fs.away }, status: 'final' })
  events.push({ t: T(end + 2_000), type: 'feed', gameId: id, event: { id: 'final', kind: 'status', source: 'espn', title: `Full time: ${home.short} ${fs.home}, ${away.short} ${fs.away}`, score: [fs.away, fs.home] } })
  const key = espn.keyPlays(LEAGUE, plays)
  const turns = markers(key.map(({ play: p, kind }) => ({ id: p.id, gameId: id, at: p.at, kind, source: 'espn' as const, title: p.text })), lines.home ?? [], 12)
  const big = new Set(turns.map((m) => m.event.id))
  for (const { play: p, kind } of key) {
    events.push({
      t: T(Date.parse(p.at)), type: 'feed', gameId: id, ...(big.has(p.id) || kind === 'score' ? { moment: true } : {}),
      event: {
        id: `play:${p.id}`, kind, source: 'espn', title: p.text, score: [p.away, p.home], ...(p.clock ? { clock: p.clock } : {}),
        ...(kind === 'score' ? { detail: `${home.short} ${p.home}, ${away.short} ${p.away}` } : {}),
      },
    })
  }

  // Paper positions on Polymarket: bought at the price before kickoff.
  const poly = (p: Pick) => markets.find((m) => m.venue === 'polymarket' && m.pick === p)
  const paper = (hid: string, p: Pick, contracts: number) => {
    const m = poly(p)
    if (!m?.yesPrice) throw new Error(`No Polymarket price for ${p}`)
    return { id: hid, marketId: m.id, side: 'yes' as const, contracts, costUsd: Math.round(contracts * m.yesPrice * 100) / 100 }
  }
  const holdings = [paper('paper-away', 'away', 60), paper('paper-draw', 'draw', 25)]

  // Sorting is stable: at one moment, prices land before the plays and results.
  const order: Partial<Record<Event['type'], number>> = { price: 0, score: 1, win: 1, feed: 2, close: 3, resolve: 4 }
  events.sort((a, b) => a.t - b.t || (order[a.type] ?? 2) - (order[b.type] ?? 2))
  const fixture = fixtureSchema.parse({
    version: 1, title: `${home.short} v ${away.short}, ${new Date(board.startsAt).toLocaleDateString('en-GB', { month: 'short', day: 'numeric', timeZone: 'Europe/London' })}`,
    kind: 'recorded', startIso: new Date(start).toISOString(), durationMs, mockAtMs: Math.floor(durationMs * 0.6), focusGameId: id,
    games: [{ id, league: LEAGUE, away, home, startsAt: new Date(kick).toISOString(), status: 'scheduled', externalIds: { jupiterEventIds: [] } }],
    markets, holdings,
    // Injuries and form on the page today are today's, not that day's: left out.
    info: [{ id, injuries: [], form: null, records: {}, book: detail.book, ...(detail.venue ? { venue: detail.venue } : {}) }],
    events: events.filter((e) => e.t <= durationMs),
  })
  const file = path.join(import.meta.dirname, '..', 'fixtures', `replay-${LEAGUE}-${AWAY}-${HOME}.json`)
  writeFileSync(file, JSON.stringify(fixture) + '\n')
  console.log(`Wrote ${file}`)
  console.log(`${markets.length} markets, ${fixture.events.length} events, ${Math.round(durationMs / 60_000)} minutes`)
  for (const m of markets) console.log(`  ${m.venue.padEnd(10)} ${m.title.padEnd(26)} ${m.yesPrice?.toFixed(3)}`)
  for (const h of fixture.holdings) console.log(`  ${h.id} ${h.contracts} ${h.side} $${h.costUsd}`)
  for (const m of turns) console.log(`  ${Math.round(T(Date.parse(m.event.at)) / 60_000)}m ${m.event.title.slice(0, 60)}: ${m.from.toFixed(2)} to ${m.to.toFixed(2)}`)
}
main().catch((e: Error) => { console.error(e); process.exit(1) })
