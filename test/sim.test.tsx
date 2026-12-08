// Swing, Perps, the Feed and the scenario ticket: the rules in
// docs/contracts.md, run in the browser simulation until the programs deploy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { fixtureSchema } from '../lib/replay/fixture'
import { ReplayEngine } from '../lib/replay/engine'
import { Ctx, type LiveValue } from '../lib/client/live'
import type { FeedEvent, Game, Market, UnifiedPosition, Venue, ViewState } from '../lib/model/types'
import { VENUES } from '../lib/model/types'
import { withoutVenues } from '../lib/model/hide'
import type { Point } from '../lib/model/series'
import { feeds, playsOf, shareOf, type FeedSet } from '../lib/sim/feed'
import {
  addTrigger, emptyAccount, faucet, health, liquidationPrice, placePerp, step, swingBuy, swingCall, swingFee, swingQuote, windowAt, isTie, type Account, type Ctx as XCtx,
} from '../lib/sim/exchange'
import { premiumOf, triggerRates } from '../lib/sim/premium'
import { fitSoccer, scenarios, soccer } from '../lib/model/scenario'
import { GameView } from '../components/GameView'
import { swingPhase } from '../lib/model/swingHours'
import { clockDrift, clockLeft, scoreAt } from '../lib/sim/drift'
import { swingQuote as houseSwing } from '../lib/sim/house'
import { SwingScreen } from '../components/swing/SwingScreen'
import { PerpsScreen } from '../components/perps/PerpsScreen'

const game = (over: Partial<Game> = {}): Game => ({
  id: 'nfl-2026-12-06-kc-buf', league: 'nfl', startsAt: '2026-12-06T18:00:00Z', status: 'live',
  home: { code: 'buf', name: 'Buffalo Bills', short: 'Bills' }, away: { code: 'kc', name: 'Kansas City Chiefs', short: 'Chiefs' },
  score: { home: 7, away: 3, period: 'Q2', clock: '8:00' }, externalIds: { jupiterEventIds: [] }, ...over,
})
const mkt = (venue: Venue, pick: 'home' | 'away', yes: number): Market => ({
  id: `${venue}:${pick}`, venue, gameId: 'g', kind: 'winner', title: pick, yesPrice: yes, noPrice: 1 - yes, volume: null, status: 'open', outcome: null, url: null, pick,
})
const VEN: Venue[] = ['world', 'polymarket', 'kalshi']

/** Three venues whose home price follows `f(t)`, each a little apart. */
function lines(f: (t: number) => number, from = 0, to = 2000) {
  const series = new Map<string, Point[]>()
  const markets: Market[] = []
  VEN.forEach((v, i) => {
    const off = (i - 1) * 0.01
    const home: Point[] = [], away: Point[] = []
    for (let t = from; t <= to; t += 1) { home.push([t, f(t) + off]); away.push([t, 1 - f(t) - off]) }
    series.set(`${v}:home`, home); series.set(`${v}:away`, away)
    markets.push(mkt(v, 'home', home.at(-1)![1]), mkt(v, 'away', away.at(-1)![1]))
  })
  return { series, markets }
}

const ctxAt = (g: Game, l: ReturnType<typeof lines>, now: number, events: FeedEvent[] = []): XCtx => {
  const fs = feeds(g, l.markets, l.series, events, VEN, now, false, false)
  return { fs, twap: (r, t) => feeds(g, l.markets, l.series, events, VEN, t, false, false).feeds.find((f) => f.result === r)?.twap ?? null }
}

test('the Feed is the median of the venues, and the goal guard halts it until they agree', () => {
  const g = game()
  const l = lines((t) => (t < 1000 ? 0.6 : 0.75))
  const fs = feeds(g, l.markets, l.series, [], VEN, 900, false, false)
  const home = fs.feeds.find((f) => f.result === 'home')!
  assert.equal(home.price!.toFixed(2), '0.60')
  assert.equal(home.status, 'live')
  assert.equal(home.venues.length, 3)

  const goal: FeedEvent = { id: 'td', gameId: g.id, at: new Date(1000 * 1000).toISOString(), kind: 'score', source: 'espn', title: 'Bills touchdown', score: [3, 14] }
  const during = feeds(g, l.markets, l.series, [goal], VEN, 1005, false, false).feeds[0]!
  assert.equal(during.status, 'halted')
  assert.match(during.reason!, /Goal guard/)
  const after = feeds(g, l.markets, l.series, [goal], VEN, 1030, false, false).feeds[0]!
  assert.equal(after.status, 'live', 'resumes once the venues have agreed for ten seconds')
  assert.deepEqual(playsOf(g, [goal]).map((p) => [p.seq, p.kind, p.score]), [[1, 'home', [14, 3]]])
})

test('venues more than 8 cents apart halt the Feed', () => {
  const g = game()
  const l = lines(() => 0.5)
  l.series.set('world:home', [[0, 0.5], [1490, 0.7]])
  assert.match(feeds(g, l.markets, l.series, [], VEN, 1500, false, false).feeds[0]!.reason!, /apart/)
})

test('a World trade over a minute old is left out, so it can’t halt the Feed or hold the goal guard', () => {
  const g = game()
  const l = lines(() => 0.5)
  l.series.set('world:home', [[0, 0.5], [1200, 0.7]])
  const w = l.markets.find((m) => m.id === 'world:home')!
  Object.assign(w, { yesPrice: 0.7, priceBasis: 'last-trade', pricedAt: new Date(1200 * 1000).toISOString() })
  const home = feeds(g, l.markets, l.series, [], VEN, 1500, false, false).feeds[0]!
  assert.equal(home.status, 'live')
  assert.ok(!home.venues.some((v) => v.venue === 'world'))
  // After a score the guard lifts once the order books agree, whatever World last traded at.
  const goal: FeedEvent = { id: 'e', gameId: g.id, at: new Date(1400 * 1000).toISOString(), kind: 'score', source: 'espn', title: 'Bills touchdown', score: [3, 14] }
  assert.equal(feeds(g, l.markets, l.series, [goal], VEN, 1500, false, false).feeds[0]!.status, 'live')
})

test('Swing: Polymarket’s fee, a tie pays 50¢ both sides, and a winning share pays $1', () => {
  assert.equal(swingFee(100, 0.5).toFixed(2), '1.25')
  const g = game()
  const l = lines((t) => 0.6 + (t > 1100 ? 0.03 : 0))
  let a = faucet(emptyAccount(1000), 1000).a
  const c = ctxAt(g, l, 1010)
  const w = windowAt(c.fs, 'home')
  assert.equal(w.start, 900)
  const q = swingQuote(c, w, 0.002)
  assert.ok(q.beat !== null && Math.abs(q.beat - 0.6) < 0.001)
  const r = swingBuy(a, c, w, q, 'up', 50, 'session')
  assert.ok(r.ok, r.message)
  a = r.a
  const shares = a.swing[0]!.up
  assert.ok(a.cash < 1000 - 49.99)
  a = step(a, ctxAt(g, l, 1300))
  const h = a.swing[0]!
  assert.equal(h.outcome, 'up')
  assert.equal(h.paid, shares)

  // Flat line: the final price equals the price to beat, a tie: every share pays 50¢.
  const flat = lines(() => 0.5)
  let b = faucet(emptyAccount(1000), 1000).a
  const cf = ctxAt(g, flat, 1010)
  const wf = windowAt(cf.fs, 'home')
  b = swingBuy(b, cf, wf, swingQuote(cf, wf, 0.002), 'down', 10, 'wallet').a
  b = step(b, ctxAt(g, flat, 1300))
  assert.equal(b.swing[0]!.outcome, 'void')
  assert.ok(isTie(b.swing[0]!))
  assert.equal(b.swing[0]!.paid, b.swing[0]!.down * 0.5)
  assert.equal(swingCall(0.5, 0.5004), 'tie')
  assert.equal(swingCall(0.5, 0.5005), 'up')
  assert.equal(swingCall(0.5, 0.4995), 'down')
})

test('Swing hours: windows from kickoff, none at half-time or late in the game', () => {
  const kick = Date.parse('2026-12-06T16:30:00Z')
  const base = { id: 'x', home: { code: 'a', name: 'A', short: 'A' }, away: { code: 'b', name: 'B', short: 'B' }, startsAt: new Date(kick).toISOString(), externalIds: { jupiterEventIds: [] } }
  const epl = (status: Game['status'], clock?: string, period?: string): Game => ({ ...base, league: 'epl', status, score: clock || period ? { home: 0, away: 0, clock, period } : undefined })
  const nfl = (status: Game['status'], clock?: string, period?: string): Game => ({ ...base, league: 'nfl', status, score: { home: 0, away: 0, clock, period } })
  assert.equal(swingPhase(epl('scheduled'), kick - 60_000), 'before')
  assert.equal(swingPhase(epl('scheduled'), kick), 'open', 'the first window starts at kickoff')
  assert.equal(swingPhase(epl('scheduled'), kick - 60_000, 15), 'open', 'a lead opens them earlier')
  assert.equal(swingPhase(epl('live', "62'"), kick), 'open')
  assert.equal(swingPhase(epl('live', undefined, 'Half-time'), kick), 'break')
  assert.equal(swingPhase(epl('live', "85'"), kick), 'late')
  assert.equal(swingPhase(epl('live', "90'+3'"), kick), 'late')
  assert.equal(swingPhase(epl('live'), kick + 100 * 60_000), 'open', 'no clock: time since kickoff')
  assert.equal(swingPhase(epl('live'), kick + 110 * 60_000), 'late')
  assert.equal(swingPhase(nfl('live', '5:01', 'Q4'), kick), 'open')
  assert.equal(swingPhase(nfl('live', '4:59', 'Q4'), kick), 'late')
  assert.equal(swingPhase(nfl('live', '2:00', 'Q2'), kick), 'open')
  assert.equal(swingPhase(nfl('live', '10:00', 'OT'), kick), 'late')
  assert.equal(swingPhase(epl('final'), kick), 'over')
})

test('Perps: Phoenix margin refuses too much, the liquidation price is where health breaks, and nobody is liquidated while halted', () => {
  const g = game()
  const l = lines(() => 0.5)
  const fs = feeds(g, l.markets, l.series, [], VEN, 1000, false, false)
  const a0 = faucet(emptyAccount(1000), 1000).a
  assert.equal(placePerp(a0, fs, { result: 'home', side: 'buy', size: 20_000, type: 'market', via: 'session' }).ok, false, 'over 5x is refused')
  const r = placePerp(a0, fs, { result: 'home', side: 'buy', size: 8_000, type: 'market', via: 'session' })
  assert.ok(r.ok, r.message)
  const a = r.a
  const p = a.cross[0]!
  assert.ok(p.size === 8_000 && p.entry > 0.5 && p.entry < 0.52)
  const liq = liquidationPrice(a, fs, 'home')!
  assert.ok(liq > 0.38 && liq < p.entry)

  // Just below the liquidation price, halted after a goal: kept.
  const drop = lines((t) => (t < 1500 ? 0.5 : liq - 0.01))
  const goal: FeedEvent = { id: 'td', gameId: g.id, at: new Date(1500 * 1000).toISOString(), kind: 'score', source: 'espn', title: 'Chiefs touchdown', score: [10, 7] }
  const halted = step(a, ctxAt(g, drop, 1502, [goal]))
  assert.equal(halted.cross.length, 1)
  // Live again: liquidated.
  const live = step(halted, ctxAt(g, drop, 1600, [goal]))
  assert.equal(live.cross.length, 0)
  assert.match(live.fills[0]!.what, /Liquidated/)
})

test('an event trigger fires only on a later play, the moment it lands, at the price before it', () => {
  const g = game()
  const l = lines((t) => (t < 1500 ? 0.5 : 0.7))
  const earlier: FeedEvent = { id: 'fg', gameId: g.id, at: new Date(500 * 1000).toISOString(), kind: 'score', source: 'espn', title: 'Bills field goal', score: [3, 10] }
  const c0 = ctxAt(g, l, 1000, [earlier])
  let a = faucet(emptyAccount(1000), 1000).a
  a = addTrigger(a, c0.fs, { result: 'home', on: { kind: 'homeScores' }, do: { kind: 'open', side: 'long', size: 500 }, slippage: 0.05, via: 'session' }).a
  a = step(a, c0)
  assert.equal(a.triggers.length, 1, 'a play from before it was placed does not fire it')
  const td: FeedEvent = { id: 'td', gameId: g.id, at: new Date(1500 * 1000).toISOString(), kind: 'score', source: 'espn', title: 'Bills touchdown', score: [3, 17] }
  a = step(a, ctxAt(g, l, 1502, [earlier, td]))
  assert.equal(a.triggers.length, 0, 'fired by the touchdown at once, while the goal guard holds the Feed')
  assert.ok(a.cross[0]!.entry < 0.55, 'filled at the price before the venues repriced')
})

test('an event trigger costs a premium, is never armed while halted, waits when nothing fills, and lapses', () => {
  const g = game()
  const l = lines((t) => (t < 1500 ? 0.5 : 0.7))
  const c0 = ctxAt(g, l, 1000)
  let a = faucet(emptyAccount(1000), 1000).a
  const cash = a.cash
  const r = addTrigger(a, c0.fs, { result: 'home', on: { kind: 'homeScores' }, do: { kind: 'open', side: 'long', size: 500 }, slippage: 0.05, via: 'session', premium: premiumOf(3000, 500) })
  assert.ok(r.ok, r.message)
  assert.equal(premiumOf(3000, 500), 22.5, '3,000 micro-dollars a contract a minute, 500 contracts, 15 minutes')
  assert.ok(Math.abs(cash - r.a.cash - 22.5) < 1e-9, 'paid up front')
  assert.equal(r.a.triggers[0]!.until, 1000 + 900)

  // While halted (the goal guard after a touchdown), no new trigger.
  const td: FeedEvent = { id: 'td', gameId: g.id, at: new Date(1500 * 1000).toISOString(), kind: 'score', source: 'espn', title: 'Bills touchdown', score: [3, 17] }
  const halted = ctxAt(g, l, 1502, [td])
  assert.equal(halted.fs.feeds[0]!.status, 'halted')
  assert.match(addTrigger(r.a, halted.fs, { result: 'home', on: { kind: 'awayScores' }, do: { kind: 'open', side: 'short', size: 10 }, slippage: 0.05, via: 'session' }).message, /halted/)

  // One the account can't fill isn't spent: it waits for the next play.
  // (An account with no money: the fill is refused for margin.)
  let b = addTrigger(emptyAccount(1000), c0.fs, { result: 'home', on: { kind: 'homeScores' }, do: { kind: 'open', side: 'long', size: 500 }, slippage: 0.05, via: 'session' }).a
  b = step(b, halted)
  assert.equal(b.triggers.length, 1, 'missed, still armed')
  assert.equal(b.triggers[0]!.seq, 1, 'for plays after the one it missed')
  assert.match(b.notes[0]!.text, /missed/)

  // With no score in its 15 minutes, it lapses.
  const quiet = lines(() => 0.5, 0, 3000)
  let q = faucet(emptyAccount(1000), 1000).a
  q = addTrigger(q, ctxAt(g, quiet, 1000).fs, { result: 'home', on: { kind: 'homeScores' }, do: { kind: 'open', side: 'long', size: 10 }, slippage: 0.05, via: 'session' }).a
  q = step(q, ctxAt(g, quiet, 1800))
  assert.equal(q.triggers.length, 1)
  q = step(q, ctxAt(g, quiet, 1901))
  assert.equal(q.triggers.length, 0, 'lapsed after 15 minutes')
  assert.match(q.notes[0]!.text, /lapsed/)
})

test('trigger rates: a soccer goal is worth more than its premium only if it is likelier than the house prices it', () => {
  const g = game({ id: 'epl-2026-12-06-ars-tot', league: 'epl', score: { home: 0, away: 0, period: '2nd', clock: "60'" } })
  const r = triggerRates(g, { home: 0.45, away: 0.25, draw: 0.3 }, 'home')!
  assert.ok(r.home > r.away, 'the likelier scorer costs more to arm on')
  assert.ok(r.home >= 200 && r.home <= 65_535)
  // The price per contract for 15 minutes is a few cents: the chance of a goal in that time times the jump, plus the margin.
  assert.ok(premiumOf(r.home, 1) > 0.01 && premiumOf(r.home, 1) < 0.4, String(premiumOf(r.home, 1)))
  assert.equal(triggerRates(g, { home: 0.45, away: 0.25, draw: 0.3 }, 'share'), null)
})

test('live, the Feed counts a price only while fresh and halts below two fresh order books', () => {
  const g = game()
  const at = (s: number) => new Date(s * 1000).toISOString()
  const ms = (kalshiRead: number): Market[] => [
    { ...mkt('polymarket', 'home', 0.6), readAt: at(995) }, { ...mkt('polymarket', 'away', 0.4), readAt: at(995) },
    { ...mkt('kalshi', 'home', 0.62), readAt: at(kalshiRead) }, { ...mkt('kalshi', 'away', 0.38), readAt: at(kalshiRead) },
    { ...mkt('world', 'home', 0.7), pricedAt: at(900) }, { ...mkt('world', 'away', 0.3), pricedAt: at(900) },
  ]
  const fresh = feeds(g, ms(990), new Map(), [], VEN, 1000, false).feeds[0]!
  assert.equal(fresh.status, 'live')
  assert.deepEqual(fresh.venues.map((v) => v.venue).sort(), ['kalshi', 'polymarket'], 'World’s trade is 100 s old: left out')
  assert.equal(fresh.price!.toFixed(2), '0.61')
  const stale = feeds(g, ms(975), new Map(), [], VEN, 1000, false).feeds[0]!
  assert.equal(stale.status, 'halted', 'Kalshi read 25 s ago')
  assert.match(stale.reason!, /fresh order-book/)
})

test('take profit: a long set to close once it is up closes there, and not before', () => {
  const g = game()
  const l = lines((t) => (t < 1500 ? 0.5 : 0.6))
  let a = faucet(emptyAccount(1000), 1000).a
  const r = placePerp(a, ctxAt(g, l, 1000).fs, { result: 'home', side: 'buy', size: 1000, type: 'market', via: 'session', tp: 0.56 })
  assert.ok(r.ok, r.message)
  a = step(r.a, ctxAt(g, l, 1100))
  assert.equal(a.cross[0]?.tp, 0.56, 'still open below the target')
  a = step(a, ctxAt(g, l, 1600))
  assert.equal(a.cross.length, 0, 'closed once the price reached it')
  assert.ok(a.fills.some((f) => f.size < 0), 'closed with a sale')
})

test('settlement at full time closes at $1 or $0', () => {
  const g = game()
  const l = lines(() => 0.5)
  let a = faucet(emptyAccount(1000), 1000).a
  a = placePerp(a, feeds(g, l.markets, l.series, [], VEN, 1000, false, false), { result: 'home', side: 'buy', size: 1000, type: 'market', via: 'session' }).a
  const before = a.cash
  a = step(a, ctxAt(game({ status: 'final', score: { home: 24, away: 20 } }), l, 1100))
  assert.equal(a.cross.length, 0)
  assert.ok(a.cash - before > 480, 'the long paid out at $1')
  assert.equal(health(a, feeds(g, l.markets, l.series, [], VEN, 1100, false, false)).tier, 0)
})

test('the scenario ticket: a fitted soccer model gives back today’s prices, and a goal moves them the right way', () => {
  const fit = fitSoccer(0, { home: 0.45, away: 0.3 })
  const back = soccer(0, fit.lh, fit.la)
  assert.ok(Math.abs(back.home - 0.45) < 0.01 && Math.abs(back.away - 0.3) < 0.01)
  const g = game({ league: 'epl', score: { home: 0, away: 0, clock: "60'" } })
  const s = scenarios(g, { home: 0.45, away: 0.3, draw: 0.25 })!
  const by = Object.fromEntries(s.cases.map((c) => [c.key, c.prices]))
  assert.ok(by.home!.home > 0.6 && by.away!.home < 0.25 && by.quiet!.draw > 0.25)
  const nfl = scenarios(game(), { home: 0.6, away: 0.4, draw: 0 })!
  const n = Object.fromEntries(nfl.cases.map((c) => [c.key, c.prices.home]))
  assert.ok(n.home! > n.homeFg! && n.homeFg! > 0.6 && n.away! < n.awayFg! && n.awayFg! < 0.6)
})

// --- Rendering, across the scripted replay -------------------------------------

const fixture = fixtureSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/replay-nfl-kc-buf.json', import.meta.url), 'utf8')))
const GAME = fixture.focusGameId
function at(t: number): ViewState {
  const e = new ReplayEngine(fixture)
  e.seek(t * 1000)
  return {
    ...e.records(GAME),
    meta: { mode: 'replay', serverTime: '', wallet: null, walletKind: 'demo', sources: [], venues: VEN, replay: null },
  }
}
const noop = async () => undefined
const html = (state: ViewState, node: React.ReactNode) => renderToStaticMarkup(
  <Ctx.Provider value={{ state, link: 'open', sid: 's', wallet: null, connect: noop, disconnect: noop, replay: noop, viewing: null, view: () => undefined, replaying: false, setReplaying: () => undefined, alerts: false, setAlerts: async () => null } satisfies LiveValue}>{node}</Ctx.Provider>)

test('Swing and Perps (Basic and Pro) render through the replay, with the index and the window', () => {
  for (const t of [0, 30, 91, 140, 175]) {
    const s = at(t)
    for (const page of [<SwingScreen key="s" />, <PerpsScreen key="p" />]) {
      const out = html(s, <GameView id={GAME}>{page}</GameView>)
      assert.doesNotMatch(out, /NaN|undefined|Infinity|\[object/)
    }
  }
  const swing = html(at(91), <GameView id={GAME}><SwingScreen /></GameView>)
  assert.match(swing, /Who gains by/)
  assert.match(swing, /if their chances end above/)
  assert.match(swing, /Price to beat/)
  assert.match(swing, /Pick a side/)
  assert.match(swing, /The Momentum line/)
  assert.match(swing, /How Swing works/)
  assert.doesNotMatch(swing, /role="radiogroup" aria-label="Market"/, 'Swing has no result to pick: it trades the one line')
  const basic = html(at(91), <GameView id={GAME}><PerpsScreen /></GameView>)
  assert.match(basic, /Each 1¢ it moves/)
  assert.match(basic, /If [A-Za-z ]+ score/)
  assert.match(basic, /Your trades/)
  assert.doesNotMatch(basic, /Lock profit/)
  assert.match(basic, /median of the venues/)
  assert.doesNotMatch(basic, /Order book/)
  const pro = html(at(91), <GameView id={GAME}><PerpsScreen start="pro" /></GameView>)
  assert.doesNotMatch(pro, /NaN|undefined|Infinity|\[object/)
  assert.match(pro, /Order book/)
  assert.doesNotMatch(pro, /Lock profit/)
  assert.match(pro, /median of the venues/)
})

test('the Momentum line: home win chance plus half the draw, scaled to 100, settling at 1, 0.5 or 0', () => {
  // Chelsea 28, draw 26, Liverpool 48 adds up to 102: scaled, Chelsea's line is 40.2.
  assert.equal((shareOf({ home: 0.28, draw: 0.26, away: 0.48 }, true)! * 100).toFixed(1), '40.2')
  assert.equal(shareOf({ home: 0.6, away: 0.42 }, false)!.toFixed(4), (0.6 / 1.02).toFixed(4), 'no draw in the NFL: the home win chance, scaled')
  assert.equal(shareOf({ home: 0.28, away: 0.48 }, true), null, 'a soccer venue without a draw price has no line')

  const s = at(91)
  const g = s.games[GAME]!
  const ms = Object.values(s.markets).filter((m) => m.gameId === GAME)
  const live = feeds(g, ms, new Map(), Object.values(s.events), VEN, Date.parse(g.startsAt) / 1000 + 91, true)
  const home = live.feeds.find((f) => f.result === 'home')!.price!, away = live.feeds.find((f) => f.result === 'away')!.price!
  assert.ok(live.share.price !== null && Math.abs(live.share.price - home / (home + away)) < 0.03, 'the line follows the home side')
  assert.equal(live.share.result, 'share')
  assert.equal(live.feeds.some((f) => f.result === 'share'), false, 'Perps never sees the share')

  const end = (h: number, a: number) => feeds({ ...g, status: 'final', score: { ...g.score!, home: h, away: a } }, ms, new Map(), [], VEN, Date.parse(g.startsAt) / 1000 + 1e5, true).share.final
  assert.equal(end(24, 20), 1)
  assert.equal(end(20, 24), 0)
  assert.equal(end(20, 20), 0.5)
})

test('a feed set always numbers its plays from one', () => {
  const s = at(175)
  const g = s.games[GAME]!
  const fs: FeedSet = feeds(g, Object.values(s.markets).filter((m) => m.gameId === GAME), new Map(), Object.values(s.events), VEN, Date.parse(g.startsAt) / 1000 + 1e5, true)
  assert.deepEqual(fs.plays.map((p) => p.seq), fs.plays.map((_, i) => i + 1))
})

// --- The house (docs/contracts.md §8.3, §8.4) -------------------------------------

test('the house spline: capped at its budget, centred on the index when flat, leaning against what it holds', async () => {
  const { perpsSpline, splineLevels, capFor, HOUSE, swingQuote: houseSwing } = await import('../lib/sim/house')
  const cap = capFor(0.6)
  assert.ok(cap * 0.6 <= HOUSE.budget + 1, 'a full long loses at most the budget at full time')
  const flat = perpsSpline(0.6, 0, 0.6)
  assert.equal(flat.mid, 0.6)
  assert.deepEqual(flat.bids.map((r) => r.density), flat.asks.map((r) => r.density))

  const long = perpsSpline(0.6, cap / 2, 0.6)
  assert.ok(long.mid < 0.6, 'a long house lowers its prices to find sellers')
  assert.ok(long.bids[0]!.density < long.asks[0]!.density, 'and buys less')
  const lv = splineLevels(long, cap / 2, 0.4, 0.8)
  assert.ok(lv.bids.at(-1)!.total <= cap - cap / 2, 'never buys past its cap')

  assert.ok(perpsSpline(0.6, 0, 0.55).half > flat.half, 'the spread widens while the index is moving')

  const q = houseSwing(0.6, 0.6, 0.002, 200, 300, 0)
  assert.equal(Math.round((q.ask - q.bid) * 100), 2)
  assert.ok(houseSwing(0.6, 0.6, 0.002, 200, 300, 1000).mid > q.mid, 'a house long Down raises its Up price')
  assert.ok(houseSwing(0.6, 0.6, 0.002, 20, 300, 0).size < q.size, 'smaller near the end')
  assert.equal(houseSwing(0.6, 0.6, 0.002, 4, 300, 0).quoting, false, 'stops 5 s before the end')
})

test('after a trader goes long, the house is short, so the next long costs more', async () => {
  const { perpsBook, housePosition } = await import('../lib/sim/exchange')
  const g = game()
  const l = lines(() => 0.5)
  const fs = feeds(g, l.markets, l.series, [], VEN, 1000, false, false)
  const a0 = faucet(emptyAccount(1000), 1000).a
  const before = perpsBook(fs, 'home', a0).asks[0]!.price
  const a = placePerp(a0, fs, { result: 'home', side: 'buy', size: 4000, type: 'market', via: 'session' }).a
  assert.equal(housePosition(a, 'home'), -a.cross[0]!.size)
  const after = perpsBook(fs, 'home', a)
  assert.ok(after.asks[0]!.price > before)
  assert.ok(after.u < 0)
})

test('the clock’s drift: a leader gains with no score, so the price to beat moves with the clock', () => {
  const epl = (home: number, away: number, clock: string, over: Partial<Game> = {}) => game({ id: 'epl-2026-12-06-ars-tot', league: 'epl', score: { home, away, clock }, ...over })
  // Prices from the same Poisson model (1.45 and 1.2 goals a game), so the fit has an exact answer.
  const priced = (lead: number, minsLeft: number) => soccer(lead, (1.45 * minsLeft) / 90, (1.2 * minsLeft) / 90)
  const lead = clockDrift(epl(1, 0, "65'"), priced(1, 94 - 65), 300)!
  assert.ok(lead.share > 0.012 && lead.share < 0.02, `home 1-0 at 65': ${lead.share}`)
  const trail = clockDrift(epl(0, 1, "60'"), priced(-1, 94 - 60), 300)!
  assert.ok(trail.share < -0.012, `home 0-1 at 60': ${trail.share}`)
  // Level: the line slides a little toward the draw's 50.
  const level = clockDrift(epl(0, 0, "30'"), priced(0, 94 - 30), 300)!
  assert.ok(level.share < 0 && level.share > -0.005, `0-0: ${level.share}`)
  // Results move too: the draw gains while it's level, both wins lose.
  assert.ok(level.draw > 0 && level.home < 0 && level.away < 0)
  // NFL: a 7-point lead with 9 minutes left gains a couple of points in five minutes of the clock.
  const nflLead = clockDrift(game({ score: { home: 17, away: 10, period: 'Q4', clock: '9:00' } }), { home: 0.86, away: 0.14 }, 300)!
  assert.ok(nflLead.share > 0.01 && nflLead.share < 0.04, `nfl: ${nflLead.share}`)
  // Capped as the program caps it, and nothing for a league with no model or a game not on.
  const late = clockDrift(epl(1, 0, "89'"), { home: 0.6, away: 0.1, draw: 0.3 }, 300)!
  assert.ok(Math.abs(late.share) <= 0.05)
  assert.equal(clockDrift(game({ league: 'nba' }), { home: 0.6, away: 0.4 }, 300), null)
  assert.equal(clockDrift(epl(0, 0, "30'", { status: 'scheduled' }), { home: 0.4, away: 0.3, draw: 0.3 }, 300), null)
  // A past window: the clock is wound back across half-time, and in the break there is none.
  assert.deepEqual(clockLeft(epl(0, 0, "50'"), 300, Date.now(), 4 * 60), { left: 48, used: 5 })
  assert.equal(clockLeft(epl(0, 0, "50'"), 300, Date.now(), 10 * 60), null)
  const before = clockLeft(epl(0, 0, "50'"), 300, Date.now(), 25 * 60)!
  assert.ok(before.left > 49 && before.used <= 5, JSON.stringify(before))
  const plays = [{ seq: 1, t: 100, kind: 'home' as const, label: 'Goal', score: [1, 0] as [number, number] }]
  assert.deepEqual(scoreAt(epl(1, 0, "50'"), plays, 50), [0, 0])
  assert.deepEqual(scoreAt(epl(1, 0, "50'"), plays, 150), [1, 0])
})

test('Swing: the price to beat is the start plus the clock’s drift, and the house opens a window near 50/50', () => {
  const g = game()
  // The line rises 1.5 in the window, but the clock alone gives 1.7: the leader didn't beat it.
  const l = lines((t) => 0.6 + (t > 1100 ? 0.015 : 0))
  const base = ctxAt(g, l, 1010)
  const c: XCtx = { ...base, drift: () => 0.017 }
  const w = windowAt(c.fs, 'home')
  const q = swingQuote(c, w, 0.002)
  assert.ok(q.beat !== null && Math.abs(q.beat - 0.617) < 0.001 && q.drift === 0.017)
  let a = faucet(emptyAccount(1000), 1000).a
  a = swingBuy(a, c, w, q, 'up', 20, 'session').a
  const later = ctxAt(g, l, 1300)
  a = step(a, { ...later, drift: () => 0.017 })
  assert.equal(a.swing[0]!.outcome, 'down')
  assert.equal(a.swing[0]!.paid, 0)
  // At the start the line is the start, and the house expects the drift still to come: about even.
  assert.ok(Math.abs(houseSwing(0.6, 0.617, 0.0005, 300, 300, 0, 0.017).fair - 0.5) < 0.01)
  // Without it, a window whose price to beat includes the drift would look all but lost for Up.
  assert.ok(houseSwing(0.6, 0.617, 0.0005, 300, 300, 0).fair < 0.3)
})
