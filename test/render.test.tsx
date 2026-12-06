// Every screen, server-rendered across the replay timeline: no throw, and the
// figures a viewer relies on are on the page.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactNode } from 'react'
import { fixtureSchema } from '../lib/replay/fixture'
import { ReplayEngine } from '../lib/replay/engine'
import { Ctx, type LiveValue } from '../lib/client/live'
import type { Meta, Venue, ViewState } from '../lib/model/types'
import { VENUES } from '../lib/model/types'
import { withoutVenues } from '../lib/model/hide'
import { exposure } from '../lib/model/exposure'
import { usd } from '../lib/model/format'
import { Games, pickGame } from '../components/Games'
import { PositionsPage } from '../components/PositionsPage'
import { GameView } from '../components/GameView'
import { Discover } from '../components/Discover'
import { TradeSheet } from '../components/TradeSheet'
import { JupTradeSheet } from '../components/JupTrade'
import { BottomNav, TopBar } from '../components/Nav'
import { ReplayBar } from '../components/ReplayBar'
import { Attestation } from '../components/Attestation'
import { Landing } from '../components/landing/Landing'

const fixture = fixtureSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/replay-nfl-kc-buf.json', import.meta.url), 'utf8')))
const GAME = fixture.focusGameId

/** As deployed: Mentioned hidden. */
const SHOWN: Venue[] = ['world', 'polymarket', 'kalshi']
const ALL: Venue[] = [...VENUES]

function at(t: number, meta: Partial<Meta> = {}, venues: Venue[] = SHOWN): ViewState {
  const e = new ReplayEngine(fixture)
  e.seek(t * 1000)
  return {
    ...withoutVenues(e.records(GAME), new Set(VENUES.filter((v) => !venues.includes(v)))),
    meta: {
      mode: 'replay', serverTime: '', wallet: null, walletKind: 'demo', sources: [], venues,
      replay: { title: fixture.title, kind: 'scripted', t: t * 1000, duration: fixture.durationMs, playing: true, speed: 1, gameId: GAME }, ...meta,
    },
  }
}
const noop = async () => undefined
const html = (state: ViewState | null, node: ReactNode) => renderToStaticMarkup(
  <Ctx.Provider value={{ state, link: 'open', sid: 's', wallet: null, signedIn: false, connect: noop, disconnect: noop, signIn: noop, replay: noop, viewing: null, view: () => undefined, replaying: false, setReplaying: () => undefined, alerts: false, setAlerts: async () => null } satisfies LiveValue}>{node}</Ctx.Provider>)
const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

test('every screen renders at every point of the replay', () => {
  for (const t of [0, 10, 21, 60, 91, 117, 140, 170, 175]) {
    const s = at(t)
    for (const node of [<Games key="s" />, <PositionsPage key="p" />, <GameView key="g" id={GAME} />, <TopBar key="h" />, <BottomNav key="b" />, <ReplayBar key="r" />]) {
      const out = html(s, node)
      assert.ok(out.length > 100)
      assert.doesNotMatch(out, /NaN|undefined|Infinity|\[object/)
    }
  }
})

test('with Mentioned on, the game names each word the same way', () => {
  const s = at(21, {}, ALL)
  const e = exposure(Object.values(s.positions).filter((p) => p.gameId === GAME))
  const out = html(s, <GameView id={GAME} />)
  assert.ok(text(out).includes(usd(e.pnlUsd, { sign: true })))
  assert.match(out, /aria-label="Blitz, said, you hold yes"/)
  assert.match(text(out), /Q4 5:24/)
  assert.match(html(at(5, {}, ALL), <GameView id={GAME} />), /aria-label="Playoffs, \d+¢ chance"/)
})

test('the game page leads with the same P&L the positions add up to', () => {
  const s = at(40)
  const e = exposure(Object.values(s.positions).filter((p) => p.gameId === GAME))
  const out = text(html(s, <GameView id={GAME} />))
  for (const v of [usd(e.pnlUsd, { sign: true }), usd(e.stakedUsd), usd(e.valueUsd)]) assert.ok(out.includes(v), v)
  for (const v of ['World', 'Polymarket', 'Kalshi']) assert.ok(out.includes(v), v)
  assert.ok(!out.includes('Mentioned') && !out.includes('Blitz'), 'Mentioned is hidden')
})


test('Discover puts Mentioned first when it is on, and lists nothing already held', () => {
  const s = at(5, {}, ALL)
  const out = text(html(s, <Discover game={s.games[GAME]!} markets={Object.values(s.markets)} positions={Object.values(s.positions)} onTrade={() => undefined} />))
  assert.ok(out.indexOf('Mentioned') < out.indexOf('World') && out.indexOf('World') < out.indexOf('Polymarket'))
  assert.ok(out.includes('Playoffs') && !out.includes('Blitz'))
})

test('the trade sheet quotes, says paper trade, and closes on a locked word', () => {
  const s = at(5, {}, ALL)
  const m = Object.values(s.markets).find((x) => x.title === 'Playoffs')!
  const out = text(html(s, <TradeSheet market={m} initialSide="yes" onClose={() => undefined} />))
  assert.match(out, /Pays if it’s said \$\d+\.\d\d/)
  assert.match(out, /Paper trade, no money moves/)
  assert.match(text(html(s, <TradeSheet market={{ ...m, status: 'locked' }} initialSide="yes" onClose={() => undefined} />)), /Trading closed/)
  const live = at(5, { mode: 'live', replay: null }, ALL)
  const real = text(html(live, <TradeSheet market={m} initialSide="no" onClose={() => undefined} />))
  assert.match(real, /Connect wallet/)
  assert.doesNotMatch(real, /Paper trade/)
})

test('Polymarket rows trade through Jupiter in live mode, and only link out in a replay', () => {
  const live = at(5, { mode: 'live', replay: null })
  const m = Object.values(live.markets).find((x) => x.venue === 'polymarket' && x.status === 'open' && x.yesPrice !== null)!
  const discover = (s: ViewState) => html(s, <Discover game={s.games[GAME]!} markets={Object.values(s.markets)} positions={[]} onTrade={() => undefined} />)
  const buyLabel = `aria-label="Buy Yes on ${m.title}"`
  assert.ok(discover(live).includes(buyLabel))
  assert.ok(!discover(at(5)).includes(buyLabel))
  const sheet = text(html(live, <JupTradeSheet market={m} initialSide="yes" onClose={() => undefined} />))
  for (const v of ['Polymarket, through Jupiter', 'Pays if it wins, about', 'Connect wallet', '$5 minimum, paid in USDC']) assert.ok(sheet.includes(v), v)
})

test('the price board lines up each result across venues, and marks the cheapest', () => {
  const out = html(at(5, { mode: 'live', replay: null }), <GameView id={GAME} />)
  assert.match(out, /aria-label="Result prices by venue"/)
  // Chiefs: World 62, Polymarket about 62, Kalshi about 60: Kalshi is cheapest.
  assert.match(out, /aria-label="[^"]*Chiefs on Kalshi, \d+¢, cheapest, opens Kalshi"/)
  assert.match(out, /aria-label="Buy [^"]*Bills on Polymarket, \d+¢[^"]*"/)
  assert.match(out, /aria-label="[^"]*Bills on World, \d+¢[^"]*opens World"/)
  for (const v of ['Spread', 'Total']) assert.match(text(out), new RegExp(v))
  assert.doesNotMatch(html(at(5), <GameView id={GAME} />), /aria-label="Buy /, 'a replay buys nothing on Polymarket')
})

test('a spread or total stated the other way round is turned around onto one row', async () => {
  const { board } = await import('../lib/model/board')
  const s = at(5)
  const g = s.games[GAME]!
  const base = Object.values(s.markets).find((m) => m.id === 'polymarket:DEMO-KC25')!
  const flipped = { ...base, id: 'kalshi:X', venue: 'kalshi' as const, pick: 'home' as const, line: 2.5, yesPrice: 0.55 }
  const b = board(g, [base, flipped], 'spread')
  assert.equal(b.rows.length, 1)
  assert.equal(b.rows[0]!.cells.kalshi!.side, 'no')
  assert.equal(b.rows[0]!.cells.kalshi!.price.toFixed(2), '0.45')
  assert.equal(b.rows[0]!.best, 'kalshi')
  const whole = board(g, [base, { ...flipped, line: 3 }], 'spread')
  assert.equal(whole.rows.length, 1)
  assert.equal(whole.rows[0]!.cells.kalshi, undefined, 'a whole-number line can push, so it is not turned around')
  assert.equal(board(g, [{ ...base, byTeam: true }], 'spread').rows.length, 0, 'a team-only World token is never on the board')
})

test('the home page sells Swing and Perps: each game’s index, and the way into both', () => {
  const out = html(at(5, { mode: 'live', replay: null, walletKind: 'none' }), <Games />)
  assert.match(out, /aria-label="Index for each result"/)
  assert.match(out, /title="Median of World, Polymarket, Kalshi"/)
  assert.match(out, new RegExp(`href="/game/${GAME}/perps"`))
  assert.match(out, new RegExp(`href="/game/${GAME}/swing"`))
  for (const v of ['Trade the momentum', 'Three ways to trade a game', 'Lock profit', 'One-tap']) assert.ok(text(out).includes(v), v)
})

test('a source that is off or down is said, not shown as no positions', () => {
  const s = at(5, {
    mode: 'live', replay: null,
    sources: [{ id: 'pos-world', label: 'World positions', state: 'off', detail: 'Off' }, { id: 'pos-jupiter', label: 'Polymarket positions', state: 'error', detail: '503' }],
  })
  const out = text(html(s, <GameView id={GAME} />))
  assert.match(out, /World positions are not connected/)
  assert.match(out, /Polymarket isn’t answering right now/)
})

test('empty, loading and unknown-game states render', () => {
  assert.match(text(html(null, <Games />)), /Loading games/)
  assert.match(text(html(null, <GameView id={GAME} />)), /Loading/)
  assert.match(text(html(at(0), <GameView id="nfl-2020-01-01-a-b" />)), /isn’t on the slate/)
  assert.match(text(html(at(0), <Attestation variant="full" onConfirm={async () => null} onCancel={() => undefined} />)), /Before you trade/)
})

test('somebody with no wallet is told what this is for, and how to start', () => {
  const s = at(5, { mode: 'live', replay: null, walletKind: 'none', demo: { gameId: GAME, title: 'A game' } })
  const out = text(html({ ...s, positions: {} }, <Games />))
  for (const v of ['Trade the momentum', 'Add wallet', 'Up next']) assert.ok(out.includes(v), v)
  const none = text(html({ ...s, positions: {} }, <PositionsPage />))
  assert.match(none, /Add a wallet to see everything it holds/)
})

test('the home page lists the games, and leads with the profit once there is a wallet', () => {
  const s = at(5, { mode: 'live', replay: null, walletKind: 'none', demo: { gameId: GAME, title: 'A game' } })
  assert.match(text(html({ ...s, positions: {} }, <Games />)), /Chiefs|\bkc\b/i)
  const held = text(html(at(40), <Games />))
  assert.ok(held.includes(usd(exposure(Object.values(at(40).positions)).pnlUsd, { sign: true })))
})

test('every position is on the positions page, and adds up to its headline', () => {
  const s = at(40)
  const all = Object.values(s.positions)
  const out = text(html(s, <PositionsPage />))
  for (const p of all) assert.ok(out.includes(p.marketTitle), p.marketTitle)
  assert.ok(out.includes(usd(exposure(all).pnlUsd, { sign: true })))
})

test('positions with no known cost show their worth, never a profit', () => {
  const s = at(40)
  const positions = Object.fromEntries(Object.entries(s.positions).map(([k, p]) => [k, { ...p, costUsd: null, pnlUsd: null }]))
  const out = text(html({ ...s, positions }, <PositionsPage />))
  assert.match(out, /Worth now, on these games/)
  assert.doesNotMatch(out, /Your profit/)
})


test('the game put forward is one you hold', () => {
  const s = at(5)
  const held = new Map([[GAME, Object.values(s.positions)]])
  assert.equal(pickGame(Object.values(s.games), held)?.id, GAME)
})

test('the landing page leads with trading the swing, names every product, and leads into the app', () => {
  const out = renderToStaticMarkup(<Landing />)
  const words = text(out)
  for (const v of ['Trade the momentum', 'A new kind of market', 'Don’t bet on the final score.', 'Outcome markets', 'Momentum markets pay you for every swing.', '+82% on a Swing call', 'Call the next five seconds', 'Up or down. Five minutes.', 'Ride the run.', 'Out on the touchdown.', 'Lock in the win.', 'Every price is the middle of World, Polymarket and Kalshi.', 'Open the app']) assert.ok(words.includes(v), v)
  assert.ok(words.indexOf('Up or down. Five minutes.') < words.indexOf('Every price is the middle'), 'Swing comes before the index')
  assert.match(out, /href="\/"/, 'locally the app is this server\'s root')
  assert.doesNotMatch(words, /devnet/i)
})
