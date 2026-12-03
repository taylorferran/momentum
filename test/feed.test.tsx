// The live feed and everything drawn from it: pure rules, the ESPN and news
// parsers, and the real-game replay through every screen.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Game, Market, UnifiedPosition, ViewState, WordState } from '../lib/model/types'
import { teamByCode } from '../lib/matching/teams'
import { around, joinSeries, SeriesBuf, valueAt, type Point } from '../lib/model/series'
import { MoveDetector } from '../lib/model/moves'
import { endsNow, need, yesNow } from '../lib/model/needs'
import { fair, impliedFromAmerican, sameBets } from '../lib/model/compare'
import { affects, holdings, movers } from '../lib/model/affects'
import { markers } from '../lib/model/markers'
import { gameFor, tokenFor } from '../lib/matching/listed'
import { mentions } from '../lib/model/words'
import { parseRss } from '../lib/adapters/news'
import { findPlayer, keyPlays, parseScoreboard, playTime, type Play } from '../lib/adapters/espn'
import { fixtureSchema } from '../lib/replay/fixture'
import { ReplayEngine } from '../lib/replay/engine'
import { Ctx, type LiveValue } from '../lib/client/live'
import { GameView } from '../components/GameView'
import { Games, closeness } from '../components/Games'
import { Feed } from '../components/Feed'

const game = (over: Partial<Game> = {}): Game => ({
  id: 'nba-2026-12-01-mem-phi', league: 'nba', away: teamByCode('nba', 'mem')!, home: teamByCode('nba', 'phi')!,
  startsAt: '2026-12-02T00:00:00Z', status: 'live', score: { home: 60, away: 55, period: 'Q3', clock: '4:00' },
  externalIds: { jupiterEventIds: [], mentionedMarketIds: [] }, ...over,
})
const market = (over: Partial<Market>): Market => ({
  id: 'm', venue: 'polymarket', gameId: 'g', kind: 'winner', title: 't', yesPrice: 0.5, noPrice: null, volume: 10_000,
  status: 'open', outcome: null, url: null, ...over,
})
const pos = (over: Partial<UnifiedPosition>): UnifiedPosition => ({
  id: 'p', venue: 'polymarket', gameId: 'g', marketId: 'm', marketTitle: 't', side: 'yes', contracts: 10, avgPriceUsd: 0.5,
  markPriceUsd: 0.5, costUsd: 5, valueUsd: 5, pnlUsd: 0, status: 'open', url: null, ...over,
})

test('a price line survives slicing, backfill and trimming', () => {
  const b = new SeriesBuf('k', 'g')
  for (let i = 0; i < 50; i++) b.push(1000 + i * 10, i / 100)
  b.backfill(Array.from({ length: 30 }, (_, i): Point => [900 + i, 0.5]))
  const back = joinSeries(JSON.parse(JSON.stringify(b.parts())))
  assert.deepEqual(back.get('k'), [...b.points])
  assert.equal(b.points.length, 80)
  assert.equal(b.push(1000, 0.9), false, 'time never goes back')
  for (let i = 0; i < 3000; i++) b.push(5000 + i, i % 2)
  assert.ok(b.points.length <= 1200)
  assert.deepEqual(joinSeries(b.parts()).get('k'), [...b.points])
})

test('a gap in the line is not a flat price', () => {
  const pts: Point[] = [[0, 0.4], [60, 0.4], [1000, 0.6], [1060, 0.62]]
  assert.equal(valueAt(pts, 59), 0.4)
  assert.equal(valueAt(pts, -1), null)
  assert.equal(around(pts, new Date(900_000).toISOString()), null, 'nothing recent before it')
  assert.deepEqual(around(pts, new Date(1_030_000).toISOString()), { from: 0.6, to: 0.62 })
  assert.equal(around(pts, new Date(1_055_000).toISOString()), null, 'too soon to know')
})

test('moves: real ones speak once, small ones never', () => {
  const d = new MoveDetector()
  assert.equal(d.see('a', 0.5, 0), null)
  assert.equal(d.see('a', 0.53, 200), null)
  assert.deepEqual(d.see('a', 0.54, 300), { from: 0.5, to: 0.54, since: 0 })
  assert.equal(d.see('a', 0.6, 320), null, 'too soon for a small one')
  assert.deepEqual(d.see('a', 0.66, 330), { from: 0.54, to: 0.66, since: 300 })
})

test('what a position needs, and what it is worth if it ended now', () => {
  const g = game()
  const home = market({ id: 'h', pick: 'home' })
  const spread = market({ id: 's', kind: 'spread', pick: 'home', line: -5.5 })
  const total = market({ id: 'o', kind: 'total', pick: 'over', line: 220.5 })
  assert.equal(yesNow(home, g), true)
  assert.equal(yesNow(spread, g), false)
  assert.equal(yesNow(total, g), false)
  assert.equal(need(pos({ marketId: 'h' }), home, undefined, g).text, '76ers lead by 5')
  assert.equal(need(pos({ marketId: 'h', side: 'no' }), home, undefined, g).text, 'Needs Grizzlies to make up 5 points')
  assert.deepEqual(need(pos({ marketId: 's' }), spread, undefined, g), { standing: 'losing', text: 'Needs 1 point more to cover' })
  assert.deepEqual(need(pos({ marketId: 's', side: 'no' }), spread, undefined, g), { standing: 'winning', text: 'Covering by 0.5' })
  assert.equal(need(pos({ marketId: 'o' }), total, undefined, g).text, 'Needs 106 points more, 115 so far')
  assert.equal(need(pos({ marketId: 'o', side: 'no' }), total, undefined, g).text, 'Room for 105 points more, 115 so far')
  const before = game({ status: 'scheduled', score: undefined })
  assert.equal(need(pos({ marketId: 's' }), spread, undefined, before).text, 'Needs 76ers to win by 6 or more')
  assert.equal(need(pos({ marketId: 's', side: 'no' }), spread, undefined, before).text, 'Needs Grizzlies to lose by 5 or fewer, or win')
  const w: WordState = { id: 'w', gameId: 'g', marketId: 'w', label: 'bona', status: 'waiting', count: 0, threshold: 1 }
  assert.equal(need(pos({ word: 'bona', marketId: 'w' }), undefined, w, g).standing, 'losing')
  const e = endsNow([
    pos({ marketId: 'h' }), pos({ id: '2', marketId: 'o' }), pos({ id: '3', word: 'bona', marketId: 'w', side: 'no', costUsd: 4 }),
    pos({ id: '4', marketId: 'h', costUsd: null }), pos({ id: '5', marketId: 'x' }), pos({ id: '6', tokens: true }),
  ], { h: home, o: total }, { w }, g)
  assert.deepEqual(e, { pnlUsd: 5 - 5 + 6, decided: 3, left: 2 })
})

test('a level game decides nothing outside soccer, and soccer has draws', () => {
  const level = game({ score: { home: 50, away: 50 } })
  assert.equal(yesNow(market({ pick: 'home' }), level), null)
  const epl = game({ league: 'epl', home: teamByCode('epl', 'ars')!, away: teamByCode('epl', 'che')!, score: { home: 1, away: 1 } })
  assert.equal(yesNow(market({ pick: 'home' }), epl), false)
  assert.equal(yesNow(market({ pick: 'draw' }), epl), true)
  assert.equal(need(pos({ side: 'no' }), market({ pick: 'home' }), undefined, epl).text, 'Needs Arsenal not to win')
})

test('the same bet lines up across sources, and an ambiguous World token does not', () => {
  const g = game({ status: 'scheduled', score: undefined })
  const poly = market({ id: 'a', pick: 'home', yesPrice: 0.62 })
  const world = market({ id: 'b', venue: 'world', pick: 'home', title: '76ers win', yesPrice: 0.65, byTeam: true })
  const book = { provider: 'DraftKings', home: 0.61, away: 0.39, draw: null, spread: -4.5, spreadHome: 0.49, total: 225.5, over: 0.5 }
  const one = sameBets(g, [poly, world], book)
  assert.deepEqual(one[0]!.quotes.map((q) => [q.source, q.price]), [['world', 0.65], ['polymarket', 0.62], ['book', 0.61]])
  const two = sameBets(g, [poly, world, { ...world, id: 'c', yesPrice: null }], book)
  assert.deepEqual(two[0]!.quotes.map((q) => q.source), ['polymarket', 'book'], 'an unpriced twin still makes it ambiguous')
  const sides = sameBets(g, [
    market({ id: 'x', kind: 'spread', pick: 'away', line: 4.5, yesPrice: 0.53 }),
    market({ id: 'y', venue: 'world', kind: 'spread', pick: 'home', line: -4.5, yesPrice: 0.46 }),
    market({ id: 'z', kind: 'total', pick: 'under', line: 225.5, yesPrice: 0.48 }),
  ], book)
  assert.deepEqual(sides.map((b) => [b.title, b.quotes.map((q) => `${q.source} ${q.price.toFixed(2)}`).join(' ')]), [
    ['76ers -4.5', 'world 0.46 polymarket 0.47 book 0.49'], ['Over 225.5', 'polymarket 0.52 book 0.50'],
  ])
  assert.ok(Math.abs(impliedFromAmerican(-150)! - 0.6) < 1e-9 && impliedFromAmerican(null) === null)
  assert.ok(Math.abs(fair([0.6, 0.45]).reduce((a, b) => a! + b!, 0)! - 1) < 1e-9)
  assert.deepEqual(fair([0.6, null]), [null, null])
})

test('a World winner token is tied to the game it was listed eight days before', () => {
  const t = (s: string) => Date.parse(`2026-${s}Z`)
  // Real listing times and starts, 76ers.
  const tokens = [{ id: 'season', listedAt: t('11-05T00:20') }, { id: 'a', listedAt: t('11-24T00:50') }, { id: 'b', listedAt: t('11-25T00:51') }, { id: 'c', listedAt: t('11-28T08:55') }]
  assert.equal(tokenFor(tokens, t('12-02T00:00'))?.id, 'a')
  assert.equal(tokenFor(tokens, t('12-03T00:00'))?.id, 'b')
  assert.equal(tokenFor(tokens, t('12-20T00:00')), null)
  assert.equal(tokenFor([{ id: 'x', listedAt: t('11-23T00:38') }], t('12-01T20:00'))?.id, 'x', 'soccer lists a little earlier')
  assert.equal(tokenFor([{ id: 'x', listedAt: t('11-24T00:00') }, { id: 'y', listedAt: t('11-24T03:00') }], t('12-02T00:00')), null, 'two that fit is no match')
  const games = [{ id: 1, startsAt: '2026-12-02T00:00:00Z' }, { id: 2, startsAt: '2026-12-03T00:00:00Z' }]
  assert.equal(gameFor(games, t('11-25T00:51'))?.id, 2)
  assert.equal(gameFor(games, t('11-05T00:20')), null)
})

test('what affects a wallet is what it holds', () => {
  const h = holdings([pos({ marketId: 'h' }), pos({ id: '2', marketId: 'w', word: 'bona', venue: 'mentioned' })])
  const ev = { id: 'e', gameId: 'g', at: '', source: 'espn' as const, title: '' }
  assert.equal(affects({ ...ev, kind: 'score' }, h), true)
  assert.equal(affects({ ...ev, kind: 'move', marketIds: ['other'] }, h), false)
  assert.equal(affects({ ...ev, kind: 'news', marketIds: ['w'] }, h), true)
  const onlyWord = holdings([pos({ marketId: 'w', word: 'bona', venue: 'mentioned' })])
  assert.equal(affects({ ...ev, kind: 'score' }, onlyWord), false, 'a basket says nothing about a word')
  assert.equal(affects({ ...ev, kind: 'status' }, holdings([])), false)
  const base = { price: 0.5, at: '2026-12-02T00:00:00Z' }
  const list = movers([market({ id: 'a', yesPrice: 0.6, base }), market({ id: 'b', yesPrice: 0.3, base }), market({ id: 'c', yesPrice: 0.9, base, volume: 10 }), market({ id: 'd', yesPrice: 0.9, base, pick: 'under' })])
  assert.deepEqual(list.map((m) => m.market.id), ['b'], 'one row per bet')
})

test('one swing is credited to one moment', () => {
  const pts: Point[] = Array.from({ length: 60 }, (_, i): Point => [i * 30, i < 20 ? 0.4 : i < 40 ? 0.6 : 0.61])
  const at = (s: number) => new Date(s * 1000).toISOString()
  const ev = (id: string, s: number, kind: 'score' | 'play' | 'trade') => ({ id, gameId: 'g', at: at(s), kind, source: 'espn' as const, title: id })
  const m = markers([ev('foul', 570, 'play'), ev('three', 575, 'score'), ev('trade', 572, 'trade'), ev('late', 1300, 'score')], pts)
  assert.deepEqual(m.map((x) => x.event.id), ['three'])
})

test('headlines: whole words, entities decoded, unsafe links dropped', () => {
  assert.ok(mentions('Sixers’ Bona starts', 'bona') && !mentions('Bonanza in Philly', 'Bona') && mentions('Mbappé scores', 'Mbappé'))
  const xml = `<rss><item><title>A &amp; B&#39;s &lt;b&gt; - Outlet</title><link>https://x.y/1</link><pubDate>Tue, 01 Dec 2026 18:58:00 GMT</pubDate><source url="u">Outlet</source></item>
    <item><title>Bad</title><link>javascript:alert(1)</link><pubDate>Tue, 01 Dec 2026 18:58:00 GMT</pubDate></item><item><title>No date</title><link>https://x.y/2</link></item></rss>`
  assert.deepEqual(parseRss(xml), [{ title: "A & B's <b>", url: 'https://x.y/1', source: 'Outlet', at: '2026-12-01T18:58:00.000Z' }])
})

test('ESPN: a play stamped outside the game is refused', () => {
  const start = '2026-12-01T00:00:00Z'
  assert.equal(playTime({ wallclock: '2026-12-01T00:40:00Z' }, start), '2026-12-01T00:40:00.000Z')
  // A real NHL game: venue-local time labelled UTC. The minute it was entered is used instead.
  assert.equal(playTime({ wallclock: '2026-11-30T18:19:57Z', modified: '2026-12-01T00:30Z' }, start), '2026-12-01T00:30:00.000Z')
  assert.equal(playTime({ wallclock: '2026-11-30T18:19:57Z' }, start), null)
})

test('ESPN: scoreboard, squads and key plays', () => {
  const team = (id: string, homeAway: string, displayName: string, score: string) => ({ homeAway, score, team: { id, displayName, abbreviation: null } })
  const [g] = parseScoreboard('nba', { events: [{
    id: '1', date: '2026-12-02T00:00Z', competitions: [{
      status: { displayClock: '4:12', period: 5, type: { state: 'in', name: 'STATUS_IN_PROGRESS' } },
      competitors: [team('20', 'home', 'Philadelphia 76ers', '101'), team('29', 'away', 'Memphis Grizzlies', '99')],
      broadcasts: [{ names: ['NBC', 'NBC'] }],
    }],
  }] })
  assert.deepEqual([g!.home.code, g!.away.code, g!.score?.home, g!.score?.period, g!.tv], ['phi', 'mem', 101, 'OT', ['NBC']])
  assert.deepEqual(findPlayer('bona', [{ side: 'home', players: [{ name: 'Adem Bona', last: 'Bona' }] }]), { side: 'home', name: 'Adem Bona' })
  const twice = [{ side: 'home' as const, players: [{ name: 'A Brown', last: 'Brown' }] }, { side: 'away' as const, players: [{ name: 'B Brown', last: 'Brown' }] }]
  assert.equal(findPlayer('Brown', twice), null, 'two players share the name')
  const p = (id: string, over: Partial<Play>): Play => ({ id, at: start(id), text: id, label: '', scoring: false, points: 0, home: 0, away: 0, clock: 'Q1 5:00', homeWin: 0.5, ...over })
  const start = (id: string) => new Date(Date.parse('2026-12-02T00:00:00Z') + Number(id) * 1000).toISOString()
  const plays = [p('1', { scoring: true, home: 2 }), p('2', { text: 'X enters the game for Y', homeWin: 0.6 }), p('3', { scoring: true, home: 5, homeWin: 0.6 }), p('4', { label: 'End Period', text: 'End of the 1st Quarter', homeWin: 0.6 })]
  assert.deepEqual(keyPlays('nba', plays).map((k) => [k.play.id, k.kind]), [['3', 'score'], ['4', 'status']], 'a substitution never owns the swing')
  assert.equal(keyPlays('nfl', [p('1', { scoring: true, home: 7 })])[0]!.kind, 'score')
})

// ── The real game ────────────────────────────────────────

const fixture = fixtureSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/replay-nba-min-okc.json', import.meta.url), 'utf8')))
const GAME = fixture.focusGameId
const MIN = 60_000
const at = (min: number): ViewState => {
  const e = new ReplayEngine(fixture)
  e.seek(min * MIN)
  return {
    ...e.records(GAME),
    meta: { mode: 'replay', serverTime: e.clock, wallet: null, walletKind: 'demo', sources: [], venues: ['mentioned', 'world', 'polymarket', 'kalshi'], replay: { title: fixture.title, kind: 'recorded', t: min * MIN, duration: fixture.durationMs, playing: true, speed: 30, gameId: GAME } },
  }
}
const noop = async () => undefined
const html = (state: ViewState, node: React.ReactNode) => renderToStaticMarkup(
  <Ctx.Provider value={{ state, link: 'open', sid: 's', wallet: null, signedIn: false, connect: noop, disconnect: noop, signIn: noop, replay: noop, viewing: null, view: () => undefined, replaying: true, setReplaying: () => undefined, alerts: false, setAlerts: async () => null } satisfies LiveValue}>{node}</Ctx.Provider>)
const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

test('the real game plays through every screen', () => {
  for (const t of [0, 5, 12, 30, 70, 116, 145, 158, 161]) {
    const s = at(t)
    for (const node of [<GameView key="g" id={GAME} />, <Games key="s" />]) {
      const out = html(s, node)
      assert.doesNotMatch(out, /NaN|undefined|Infinity|\[object/, `at ${t}`)
    }
  }
})

test('the swing, the play beside it, and what it means to the wallet are on the page', () => {
  const s = at(145)
  const out = text(html(s, <GameView id={GAME} />))
  for (const v of ['If it ended now', 'Win chance, ESPN', 'Ajay Mitchell makes 23-foot three point jumper']) assert.ok(out.includes(v), v)
  const events = Object.values(s.events)
  assert.ok(events.some((e) => e.kind === 'move') && events.some((e) => e.kind === 'trade' && e.source === 'mentioned'))
  assert.ok(events.every((e) => Date.parse(e.at) <= Date.parse(s.meta.serverTime)), 'nothing from the future')
  assert.ok(Object.values(s.series).some((p) => p.key === `pnl:${GAME}`))
  assert.match(text(html(s, <Feed events={events} positions={Object.values(s.positions)} />)), /You hold this/)
})

test('it ends the way it really ended', () => {
  const s = at(fixture.durationMs / MIN)
  const g = s.games[GAME]!
  assert.deepEqual([g.status, g.score?.away, g.score?.home], ['final', 113, 106])
  const said = Object.values(s.words).filter((w) => w.status === 'said').map((w) => w.label).sort()
  assert.deepEqual(said, ['Charlotte', 'Differential', 'Randle'])
  assert.match(Object.values(s.words).find((w) => w.label === 'Randle')!.snippet!, /Julius Randle/)
  for (const m of Object.values(s.markets)) assert.equal(m.status, 'resolved', m.title)
})

test('seeking the real game is deterministic', () => {
  const a = new ReplayEngine(fixture), b = new ReplayEngine(fixture)
  a.seek(100 * MIN)
  for (let t = 1; t <= 100; t++) b.seek(t * MIN)
  assert.deepEqual(a.records(GAME), b.records(GAME))
  b.seek(150 * MIN)
  b.seek(100 * MIN)
  assert.deepEqual(a.records(GAME), b.records(GAME))
})

test('closest games first', () => {
  const tight = closeness(game({ homeWin: 0.52 })), blow = closeness(game({ homeWin: 0.97 }))
  assert.ok(tight < blow && blow < closeness(game({ status: 'scheduled' })))
})
