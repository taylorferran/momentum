import test from 'node:test'
import assert from 'node:assert/strict'
import { etDate, findGame, gameId, parseKalshiTicker, parsePolymarketSlug, parseTitle } from '../lib/matching/match'
import { resolveTeam, splitTeamPair } from '../lib/matching/teams'
import { parseScore, toMarket as jupMarket, midPrice } from '../lib/adapters/jupiter'
import { toMarket as kalshiMarket } from '../lib/adapters/kalshi'
import { topMarkets, venueOf } from '../lib/server/live'
import { splitMatches } from '../components/Words'
import { cents, usd } from '../lib/model/format'
import type { Game, Market } from '../lib/model/types'

// Real identifiers seen on 2026-11-30.
test('each venue\'s name for the same game gives the same id', () => {
  const p = parsePolymarketSlug('nfl-kc-la-2026-12-04')!
  // Slug says Dec 4 (UTC); kickoff is Dec 3 in New York.
  const id = gameId(p.league, new Date(1796346900 * 1000).toISOString(), p.away, p.home)
  assert.equal(id, 'nfl-2026-12-03-kc-lar')
  const k = parseKalshiTicker('KXNFLGAME-26DEC03KCLAR-KC')!
  assert.equal(`${k.league}-${k.date}-${k.away.code}-${k.home.code}`, id)
  assert.equal(parseKalshiTicker('KXNBASPREAD-26NOV30DENDET-DET28')!.home.code, 'det')
  assert.deepEqual(parseTitle('nba', 'Memphis Grizzlies @ Philadelphia 76ers')!.map((t) => t.code), ['mem', 'phi'])
  assert.deepEqual(parseTitle('nfl', 'Kansas City Chiefs @ LA Rams')!.map((t) => t.code), ['kc', 'lar'])
})

test('things that are not games are not matched', () => {
  assert.equal(parsePolymarketSlug('nfl-team-to-make-postseason'), null)
  assert.equal(parsePolymarketSlug('nba-2027-champion'), null)
  assert.equal(parsePolymarketSlug('pro-football-nfc-east-champion'), null)
  assert.equal(parseKalshiTicker('KXCHESSWORLDCHAMPION-CHESS26-JSIN'), null)
  assert.equal(parseTitle('nfl', 'Tottenham vs Arsenal'), null)
  assert.equal(parseTitle('nba', 'Salesforce Earnings Call'), null)
})

test('a name two teams share is nobody', () => {
  assert.equal(resolveTeam('nfl', 'Los Angeles'), null)
  assert.equal(resolveTeam('nba', 'New York')?.code, 'nyk')
  assert.equal(resolveTeam('nfl', 'New York G')?.code, 'nyg')
})

test('every pair of teams splits back to itself', () => {
  for (const league of ['nfl', 'nba'] as const) {
    const codes = league === 'nfl'
      ? 'ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAC KC LV LAC LAR MIA MIN NE NO NYG NYJ PHI PIT SF SEA TB TEN WAS'.split(' ')
      : 'ATL BOS BKN CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS'.split(' ')
    for (const a of codes) for (const b of codes) {
      if (a === b) continue
      const r = splitTeamPair(league, a + b)
      // Null (refused as ambiguous) is allowed; the wrong pair never is.
      if (r) assert.deepEqual(r.map((t) => t.code), [resolveTeam(league, a)!.code, resolveTeam(league, b)!.code], a + b)
    }
  }
})

const game = (id: string, startsAt: string, away: string, home: string): Game => ({
  id, league: 'nfl', startsAt, status: 'scheduled',
  away: resolveTeam('nfl', away)!, home: resolveTeam('nfl', home)!,
  externalIds: { jupiterEventIds: [], mentionedMarketIds: [] },
})

test('findGame needs both teams in the window, and refuses two candidates', () => {
  const a = game('a', '2026-12-04T01:15:00Z', 'kc', 'lar')
  const teams: [ReturnType<typeof resolveTeam> & object, ReturnType<typeof resolveTeam> & object] = [a.away, a.home]
  const q = { league: 'nfl' as const, teams }
  assert.equal(findGame([a], { ...q, startsAt: '2026-12-04T01:20:00Z' })?.id, 'a')
  assert.equal(findGame([a], { ...q, startsAt: '2026-12-06T01:20:00Z' }), null)
  assert.equal(findGame([a], q), null, 'no date at all is not a match')
  assert.equal(findGame([a, game('b', '2026-12-04T05:00:00Z', 'lar', 'kc')], { ...q, startsAt: '2026-12-04T01:20:00Z' }), null)
  assert.equal(findGame([a], { league: 'nfl', teams: [a.away, resolveTeam('nfl', 'sea')!], startsAt: a.startsAt }), null)
  assert.equal(etDate('2026-12-04T01:15:00Z'), '2026-12-03')
})

test('scores read away-home for US leagues', () => {
  const s = parseScore({ eventId: 'POLY-1', score: '28-65', period: 'H2', elapsed: '08:56', live: true, ended: false })
  assert.deepEqual([s.status, s.score?.away, s.score?.home], ['live', 28, 65])
  assert.equal(parseScore({ eventId: 'x', score: '6-3, 3-3', live: true }).score, null)
  assert.equal(parseScore({ eventId: 'x', ended: true, live: false }).status, 'final')
})

const G = { id: 'g', league: 'nfl' as const, away: resolveTeam('nfl', 'car')!, home: resolveTeam('nfl', 'tb')! }

test('Polymarket spreads flip sign for the second outcome', () => {
  const base = { status: 'open', title: 'Buccaneers', sportsMarketType: 'spreads', sportsLine: -1.5, pricing: { buyYesPriceUsd: 650000, sellYesPriceUsd: 640000, buyNoPriceUsd: 0, sellNoPriceUsd: 0, volume: 56 } }
  assert.equal(jupMarket({ ...base, marketId: 'POLY-6940523-1' }, G, 'e').title, 'Buccaneers +1.5')
  assert.equal(jupMarket({ ...base, marketId: 'POLY-6940523-0', title: 'Panthers' }, G, 'e').title, 'Panthers -1.5')
  assert.equal(jupMarket({ ...base, marketId: 'POLY-6940523-1' }, G, 'e').yesPrice, 0.645)
  assert.equal(midPrice(0, 0), null, 'no quote is no price, not zero')
})

test('Kalshi markets: kinds, titles, settled prices', () => {
  const m = { ticker: 'KXNFLTOTAL-26NOV30CARTB-23', title: 'Full Game: over 22.5 points scored?', yes_bid_dollars: 0.96, yes_ask_dollars: 0.97, no_bid_dollars: 0.03, no_ask_dollars: 0.04, volume_fp: 251, status: 'active' }
  const out = kalshiMarket(m, G)
  assert.equal(out.kind, 'total')
  assert.equal(out.title, 'Over 22.5 points scored')
  assert.equal(out.yesPrice, 0.965)
  assert.deepEqual([kalshiMarket({ ...m, result: 'no', status: 'finalized' }, G).yesPrice, kalshiMarket({ ...m, result: 'no' }, G).status], [0, 'resolved'])
})

test('Kalshi markets say which side and line they are, from their own words', () => {
  const m = { ticker: 'KXNFLTOTAL-26NOV30CARTB-23', title: 'x', yes_bid_dollars: 0.4, yes_ask_dollars: 0.42, no_bid_dollars: 0.58, no_ask_dollars: 0.6, volume_fp: 1, status: 'active' }
  const total = kalshiMarket({ ...m, floor_strike: 22.5 }, G)
  assert.deepEqual([total.pick, total.line, total.title], ['over', 22.5, 'Over 22.5'])
  const win = kalshiMarket({ ...m, ticker: 'KXNFLGAME-26NOV30CARTB-TB', yes_sub_title: 'Tampa Bay' }, G)
  assert.equal(win.pick, 'home')
  const spread = kalshiMarket({ ...m, ticker: 'KXNFLSPREAD-26NOV30CARTB-CAR3', yes_sub_title: 'Carolina wins by over 3.5 points', floor_strike: 3.5 }, G)
  assert.deepEqual([spread.pick, spread.line], ['away', -3.5])
  const tie = kalshiMarket({ ...m, ticker: 'KXEPLGAME-26DEC06NEWMUN-TIE', yes_sub_title: 'Tie' }, G)
  assert.deepEqual([tie.pick, tie.title], ['draw', 'Draw'])
  const nobody = kalshiMarket({ ...m, ticker: 'KXNFLGAME-26NOV30CARTB-KC', yes_sub_title: 'Kansas City' }, G)
  assert.equal(nobody.pick, undefined, 'a team not in this game is not guessed')
})

test('venue by market id; unknown providers are not guessed', () => {
  assert.equal(venueOf('POLY-6930374-0'), 'polymarket')
  assert.equal(venueOf('KXNFLGAME-26NOV30CARTB-TB'), 'kalshi')
  assert.equal(venueOf('bison-1'), null)
})

test('a held market stays listed however quiet it is', () => {
  const mk = (id: string, volume: number, status: Market['status'] = 'open'): Market => ({ id, venue: 'kalshi', gameId: 'g', kind: 'prop', title: id, yesPrice: 0.5, noPrice: 0.5, volume, status, outcome: null, url: null })
  const many = Array.from({ length: 100 }, (_, i) => mk(`m${i}`, 1000 - i))
  const out = topMarkets([...many, mk('mine', 0, 'closed')], new Set(['mine']))
  assert.equal(out[0]!.id, 'mine')
  assert.equal(out.length, 60)
})

test('transcript highlighting respects word edges and special characters', () => {
  const hits = (t: string, w: string[]) => splitMatches(t, w).filter((p) => p.hit).map((p) => p.text)
  assert.deepEqual(hits('Here comes the blitz, blitzing again', ['Blitz']), ['blitz'])
  assert.deepEqual(hits('Mbappé scores in the US, plus C++', ['Mbappé', 'C++']), ['Mbappé', 'C++'])
  assert.deepEqual(hits('nothing', []), [])
})

test('money never prints as -0 or a negative zero profit', () => {
  assert.equal(usd(-0.001, { sign: true }), '$0.00')
  assert.equal(usd(1234.5), '$1,234.50')
  assert.equal(usd(-2.5, { sign: true }), '-$2.50')
  assert.equal(usd(null), '-')
  assert.equal(cents(0.004), '<1¢')
  assert.equal(cents(null), '-')
})
