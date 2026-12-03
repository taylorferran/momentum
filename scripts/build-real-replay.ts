// Writes fixtures/replay-nba-min-okc.json from a REAL finished game: ESPN's timed
// plays, Polymarket's minute prices, and Mentioned's market, trades, outcomes and
// proof quotes. Nothing in it is invented except the paper positions, which the UI
// labels. Reads only. `pnpm replay:real`
//
//  - Mentioned's quotes carry no time, so its words settle when the game ends.
//  - World keeps no price history for a settled game, so it isn't in this replay.

import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

process.env.DATA_MODE = 'live'
const LEAGUE = 'nba' as const
const DATE = '2026-11-25'
const AWAY = 'min', HOME = 'okc'
const SLUG = 'nba-min-okc-2026-11-25'
const MENTIONED = '1795011966955'
const LEAD_MS = 12 * 60_000
const TAIL_MS = 3 * 60_000

const gammaSchema = z.array(z.looseObject({
  markets: z.array(z.looseObject({
    conditionId: z.string(), sportsMarketType: z.string().nullish(), line: z.number().nullish(),
    outcomes: z.string(), clobTokenIds: z.string(), volume: z.union([z.string(), z.number()]).nullish().transform((v) => Number(v) || 0),
  })),
})).min(1)

async function main() {
  const espn = await import('../lib/adapters/espn')
  const mentioned = await import('../lib/adapters/mentioned')
  const { fetchHistory } = await import('../lib/adapters/polymarket')
  const { getJson } = await import('../lib/server/http')
  const { fixtureSchema } = await import('../lib/replay/fixture')
  const { teamByCode, resolveTeam } = await import('../lib/matching/teams')
  const { gameId } = await import('../lib/matching/match')
  const { valueAt } = await import('../lib/model/series')
  const { markers } = await import('../lib/model/markers')
  const { displayWord } = await import('../lib/model/format')
  type Event = import('../lib/replay/fixture').FixtureEvent
  type Fx = import('../lib/replay/fixture').Fixture

  const board = (await espn.fetchScoreboard(LEAGUE, DATE)).find((g) => g.away.code === AWAY && g.home.code === HOME)
  if (!board) throw new Error('Game not on the scoreboard')
  const detail = await espn.fetchDetail(board)
  const home = teamByCode(LEAGUE, HOME)!, away = teamByCode(LEAGUE, AWAY)!
  const id = gameId(LEAGUE, board.startsAt, away, home)
  const plays = detail.plays
  const tip = Date.parse(plays[0]!.at)
  const end = Date.parse(plays.at(-1)!.at)
  const start = tip - LEAD_MS
  const durationMs = end - start + TAIL_MS
  const T = (ms: number) => Math.max(0, Math.round(ms - start))
  const events: Event[] = []
  const markets: Fx['markets'] = []

  // ── Polymarket ────────────────────────────────────────
  const gamma = await getJson(`https://gamma-api.polymarket.com/events?slug=${SLUG}`, gammaSchema)
  const rows = gamma[0]!.markets.filter((m) => ['moneyline', 'spreads', 'totals'].includes(m.sportsMarketType ?? '')).sort((a, b) => b.volume - a.volume)
  const pickRows = [
    ...rows.filter((m) => m.sportsMarketType === 'moneyline').slice(0, 1),
    ...rows.filter((m) => m.sportsMarketType === 'spreads').slice(0, 3),
    ...rows.filter((m) => m.sportsMarketType === 'totals').slice(0, 4),
  ]
  const url = `https://polymarket.com/event/${SLUG}`
  let winnerLine: [number, number][] = []
  for (const m of pickRows) {
    const names = z.array(z.string()).parse(JSON.parse(m.outcomes))
    const tokens = z.array(z.string()).parse(JSON.parse(m.clobTokenIds))
    for (const i of [0, 1]) {
      if (m.sportsMarketType === 'spreads' && i === 1) continue
      const name = names[i]!
      const team = resolveTeam(LEAGUE, name)
      const side = team?.code === HOME ? 'home' as const : team?.code === AWAY ? 'away' as const : null
      const kind = m.sportsMarketType === 'moneyline' ? 'winner' as const : m.sportsMarketType === 'spreads' ? 'spread' as const : 'total' as const
      const pick = kind === 'total' ? (i === 0 ? 'over' as const : 'under' as const) : side
      if (!pick || (kind === 'total' && i === 1)) continue
      const line = kind === 'winner' ? undefined : m.line!
      const hist = await fetchHistory(tokens[i]!, Math.floor((start - 3600_000) / 1000), Math.floor((end + TAIL_MS) / 1000))
      const first = valueAt(hist, start / 1000)
      if (first === null) continue
      const key = `polymarket:${m.conditionId.slice(0, 18)}-${i}`
      const title = kind === 'winner' ? `${team!.short} win` : kind === 'spread' ? `${team!.short} ${line! > 0 ? '+' : ''}${line}` : `Over ${line}`
      markets.push({
        id: key, venue: 'polymarket', gameId: id, kind, title, yesPrice: first, noPrice: null, volume: Math.round(m.volume),
        status: 'open', outcome: null, url, pick, line,
      })
      let last = first
      for (const [t, p] of hist) {
        if (t * 1000 <= start || p === last) continue
        events.push({ t: T(t * 1000), type: 'price', marketId: key, yes: p, no: null })
        last = p
      }
      if (kind === 'winner' && pick === 'away') winnerLine = hist
      const fs = plays.at(-1)!
      const won = kind === 'winner' ? (pick === 'home') === fs.home > fs.away
        : kind === 'spread' ? (pick === 'home' ? fs.home - fs.away : fs.away - fs.home) + line! > 0
        : fs.home + fs.away > line!
      events.push({ t: T(end + 60_000), type: 'resolve', marketId: key, outcome: won })
    }
  }

  // ── Mentioned ─────────────────────────────────────────
  const account = await mentioned.fetchMarketAccount(MENTIONED)
  if (!account) throw new Error('Mentioned market not readable')
  const proofs = await mentioned.fetchProofs(MENTIONED)
  const lockMs = Number(account.locksAt) * 1000
  account.words.forEach((w, i) => {
    const key = `mentioned:${MENTIONED}:${i}`
    markets.push({
      id: key, venue: 'mentioned', gameId: id, kind: 'word', product: 'yesno', title: w.label, yesPrice: null, noPrice: null, volume: null,
      status: 'open', outcome: null, url: `https://www.mentioned.market/market/${MENTIONED}`,
      // No trade is possible after the lock, so the pool then is the pool the last trades left.
      amm: {
        marketId: MENTIONED, wordIndex: i, yesQty: String(w.yesQuantity), noQty: String(w.noQuantity), b: String(account.liquidityParamB),
        feeBps: account.tradeFeeBps, rakeBps: account.redeemRakeBps,
      },
    })
    events.push({ t: T(Math.max(lockMs, start)), type: 'close', marketId: key })
    if (w.outcome !== null) {
      const proof = proofs.find((p) => p.word.trim().toLowerCase() === w.label.trim().toLowerCase())
      events.push({ t: T(end + 20_000 + i * 6_000), type: 'resolve', marketId: key, outcome: w.outcome, ...(proof?.quote ? { snippet: proof.quote } : {}) })
    }
  })
  for (const t of await mentioned.fetchTrades(MENTIONED)) {
    const at = Date.parse(t.blockTime)
    if (at > end || at < start - 24 * 3600_000) continue
    events.push({
      t: T(at), type: 'feed', gameId: id, event: {
        id: `trade:${t.signature}:${t.wordIndex}`, at: new Date(at).toISOString(), kind: 'trade', source: 'mentioned',
        title: `${t.username ?? `${t.trader.slice(0, 4)}…${t.trader.slice(-4)}`} ${t.isBuy ? 'bought' : 'sold'} ${t.direction === 'YES' ? 'Yes' : 'No'} on “${displayWord(account.words[t.wordIndex]!.label)}”`,
        amount: t.cost / 1e6, marketIds: [`mentioned:${MENTIONED}:${t.wordIndex}`], to: t.impliedPrice,
      },
    })
  }

  // ── The game ──────────────────────────────────────────
  let shown = ''
  for (const p of plays) {
    const t = T(Date.parse(p.at))
    const [period, ...rest] = (p.clock ?? '').split(' ')
    const score = { home: p.home, away: p.away, period: period || undefined, clock: rest.join(' ') || undefined }
    const key = JSON.stringify(score)
    if (key !== shown) events.push({ t, type: 'score', gameId: id, score, status: 'live' })
    shown = key
    if (p.homeWin !== null) events.push({ t, type: 'win', gameId: id, homeWin: p.homeWin })
  }
  const last = plays.at(-1)!
  events.push({ t: T(end + 2_000), type: 'score', gameId: id, score: { home: last.home, away: last.away }, status: 'final' })
  events.push({ t: T(end + 2_000), type: 'feed', gameId: id, event: { id: 'final', kind: 'status', source: 'espn', title: `Final: ${away.short} ${last.away}, ${home.short} ${last.home}`, score: [last.away, last.home] } })
  const key = espn.keyPlays(LEAGUE, plays)
  const turns = markers(key.map(({ play: p, kind }) => ({ id: p.id, gameId: id, at: p.at, kind, source: 'espn' as const, title: p.text })), winnerLine, 12)
  const big = new Set(turns.map((m) => m.event.id))
  for (const { play: p, kind } of key) {
    events.push({
      t: T(Date.parse(p.at)), type: 'feed', gameId: id, ...(big.has(p.id) ? { moment: true } : {}),
      event: {
        id: `play:${p.id}`, kind, source: 'espn', title: p.text, score: [p.away, p.home], ...(p.clock ? { clock: p.clock } : {}),
        ...(kind === 'score' ? { detail: `${away.short} ${p.away}, ${home.short} ${p.home}` } : {}),
      },
    })
  }

  const find = (title: string) => markets.find((m) => m.title === title)
  const paper = (id: string, title: string, side: 'yes' | 'no', contracts: number, price: number) => {
    const m = find(title)
    if (!m) throw new Error(`No market called ${title}`)
    return { id, marketId: m.id, side, contracts, costUsd: Math.round(contracts * price * 100) / 100 }
  }
  const total = markets.filter((m) => m.kind === 'total').sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0))[0]!
  const spread = markets.find((m) => m.kind === 'spread')!
  const holdings = [
    paper('paper-win', 'Timberwolves win', 'yes', 20, find('Timberwolves win')!.yesPrice!),
    paper('paper-total', total.title, 'yes', 15, total.yesPrice!),
    paper('paper-spread', spread.title, 'yes', 10, spread.yesPrice!),
    paper('paper-randle', 'Randle', 'yes', 12, 0.35),
    paper('paper-christmas', 'Christmas', 'yes', 6, 0.6),
    paper('paper-charlotte', 'Charlotte', 'no', 8, 0.7),
  ]

  // Sorting is stable: at one moment, prices land before the plays and results.
  const order: Partial<Record<Event['type'], number>> = { price: 0, amm: 0, score: 1, win: 1, feed: 2, close: 3, resolve: 4 }
  events.sort((a, b) => a.t - b.t || (order[a.type] ?? 2) - (order[b.type] ?? 2))
  const fixture = fixtureSchema.parse({
    version: 1, title: `${away.short} at ${home.short}, ${new Date(board.startsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })}`,
    kind: 'recorded', startIso: new Date(start).toISOString(), durationMs, mockAtMs: Math.floor(durationMs * 0.7), focusGameId: id,
    games: [{
      id, league: LEAGUE, away, home, startsAt: new Date(tip).toISOString(), status: 'scheduled',
      externalIds: { jupiterEventIds: [], mentionedMarketIds: [MENTIONED] },
    }],
    markets, holdings,
    // Injuries and form on the page today are today's, not that night's: left out.
    info: [{ id, injuries: [], form: null, records: {}, book: detail.book, ...(detail.venue ? { venue: detail.venue } : {}) }],
    events: events.filter((e) => e.t <= durationMs),
  })
  const file = path.join(import.meta.dirname, '..', 'fixtures', 'replay-nba-min-okc.json')
  writeFileSync(file, JSON.stringify(fixture) + '\n')
  console.log(`Wrote ${file}`)
  console.log(`${markets.length} markets, ${events.length} events, ${Math.round(durationMs / 60_000)} minutes, book ${JSON.stringify(detail.book)}`)
  for (const m of markets) console.log(` ${m.title.padEnd(22)} ${m.yesPrice?.toFixed(3) ?? 'amm'}`)
  for (const h of fixture.holdings) console.log(` ${h.id} ${h.contracts} ${h.side} $${h.costUsd}`)
  for (const m of turns) console.log(`  ${Math.round(T(Date.parse(m.event.at)) / 60_000)}m ${m.event.title}: ${m.from.toFixed(2)} to ${m.to.toFixed(2)}`)
}
main().catch((e: Error) => { console.error(e); process.exit(1) })
