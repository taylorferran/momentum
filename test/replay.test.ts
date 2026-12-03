import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fixtureSchema } from '../lib/replay/fixture'
import { ReplayEngine, TradeError } from '../lib/replay/engine'
import { exposure } from '../lib/model/exposure'
import { diff, applyPatch } from '../lib/model/diff'
import type { ViewState } from '../lib/model/types'
import { USDC } from '../lib/amm/config'

const fixture = fixtureSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/replay-nfl-kc-buf.json', import.meta.url), 'utf8')))
const GAME = fixture.focusGameId
const word = (label: string) => fixture.markets.find((m) => m.title === label)!.id
const at = (t: number) => { const e = new ReplayEngine(fixture); e.seek(t * 1000); return e }
const usd = (n: number) => BigInt(n * USDC)

test('the game starts with positions on all three venues and a P&L', () => {
  const r = at(0).records(GAME)
  const mine = Object.values(r.positions).filter((p) => p.gameId === GAME)
  assert.deepEqual([...new Set(mine.map((p) => p.venue))].sort(), ['mentioned', 'polymarket', 'world'])
  const e = exposure(mine)
  assert.equal(e.unknown, 0)
  assert.ok(e.pnlUsd !== null && Number.isFinite(e.pnlUsd))
})

test('a held word locks on cue, with its time and sentence, and P&L moves', () => {
  const before = at(19.5).records(GAME), locked = at(20.5).records(GAME), paid = at(26).records(GAME)
  const id = word('Blitz')
  assert.equal(before.words[id]!.status, 'waiting')
  assert.equal(locked.words[id]!.status, 'locked')
  assert.match(locked.words[id]!.snippet!, /blitz/i)
  assert.ok(locked.words[id]!.clock && locked.words[id]!.lockedAt)
  const pos = (r: typeof before) => Object.values(r.positions).find((p) => p.marketId === id)!
  assert.equal(pos(locked).status, 'locked')
  assert.equal(pos(paid).status, 'claimable')
  assert.ok(pos(paid).pnlUsd! > pos(before).pnlUsd!)
  // 14.1 shares less the 1% rake
  assert.ok(Math.abs(pos(paid).valueUsd! - 14.1 * 0.99) < 0.001)
})

test('the World price moves after the touchdown', () => {
  const p = (t: number) => at(t).records(GAME).markets['world:DEMO-GAME-BUF']!.yesPrice!
  assert.ok(p(57) - p(50) > 0.1)
})

test('a word bought from Discover is in positions at once, locks, and pays', () => {
  const e = at(10)
  const id = word('Playoffs')
  const t = e.buy(id, 'yes', usd(5))
  assert.ok(t.total <= usd(5) && t.total > usd(4.9))
  const pos = () => Object.values(e.records(GAME).positions).find((p) => p.marketId === id)!
  assert.ok(Math.abs(pos().costUsd! - Number(t.total) / USDC) < 1e-9)
  e.seek(91_000)
  assert.equal(pos().status, 'locked')
  e.seek(96_000)
  assert.equal(pos().status, 'claimable')
  assert.ok(pos().pnlUsd! > 0)
})

test('trading rules: closed words, limits, outside venues', () => {
  const e = at(30)
  assert.throws(() => e.buy(word('Blitz'), 'yes', usd(1)), TradeError)
  assert.throws(() => e.buy('world:DEMO-GAME-BUF', 'yes', usd(1)), TradeError)
  assert.throws(() => e.buy(word('Snow'), 'yes', usd(0.25)), TradeError)
  // 8.20 already on Fumble Yes: 6 fits under the $15 limit, 1 more does not.
  e.buy(word('Fumble'), 'yes', usd(6))
  assert.throws(() => e.buy(word('Fumble'), 'yes', usd(1)), TradeError)
  // The other side has its own limit.
  e.buy(word('Fumble'), 'no', usd(5))
})

test('seeking is deterministic, and going back drops later trades', () => {
  const a = at(100)
  const b = at(0)
  for (let t = 1; t <= 100; t++) b.seek(t * 1000)
  assert.deepEqual(a.records(GAME), b.records(GAME))
  const c = at(10)
  c.buy(word('Snow'), 'no', usd(2))
  c.seek(40_000)
  const mid = c.records(GAME)
  c.buy(word('MVP'), 'no', usd(2))
  c.seek(150_000)
  c.seek(40_000)
  const again = c.records(GAME)
  // The MVP trade was made at 40s, so it survives a seek back to 40s...
  assert.ok(Object.values(again.positions).some((p) => p.marketId === word('MVP')))
  c.seek(39_000)
  // ...and not to before it. The earlier one stays.
  const ids = Object.values(c.records(GAME).positions).map((p) => p.marketId)
  assert.ok(!ids.includes(word('MVP')) && ids.includes(word('Snow')))
  assert.ok(mid)
  c.restart()
  assert.deepEqual(c.records(GAME), at(0).records(GAME))
})

test('every market settles by the end and nothing is left without a value', () => {
  const r = at(fixture.durationMs / 1000).records(GAME)
  assert.equal(r.games[GAME]!.status, 'final')
  for (const m of Object.values(r.markets)) assert.equal(m.status, 'resolved', m.id)
  for (const p of Object.values(r.positions)) assert.ok(p.valueUsd !== null, p.id)
})

test('diff + patch reproduce the state exactly, and send little', () => {
  const e = at(0)
  const view = (): ViewState => ({
    ...e.records(GAME),
    meta: { mode: 'replay', serverTime: String(Math.random()), wallet: null, walletKind: 'demo', sources: [], replay: null, venues: [] },
  })
  let client = structuredClone(view())
  let fp = diff(null, client).fingerprint
  const idle = diff(fp, view())
  assert.equal(idle.patch, null, 'server time alone is not a change')
  for (let t = 1; t <= 170; t++) {
    e.seek(t * 1000)
    const next = view()
    const d = diff(fp, next)
    fp = d.fingerprint
    if (d.patch) {
      assert.ok(JSON.stringify(d.patch).length < 12_000)
      client = applyPatch(client, JSON.parse(JSON.stringify(d.patch)))
    }
    const strip = (v: ViewState) => JSON.parse(JSON.stringify({ ...v, meta: null }))
    assert.deepEqual(strip(client), strip(next))
  }
})

test('exposure leaves out positions with a missing figure instead of inventing profit', () => {
  const p = Object.values(at(0).records(GAME).positions)[0]!
  const e = exposure([{ ...p, costUsd: 5, valueUsd: 7 }, { ...p, costUsd: null, valueUsd: 100 }])
  assert.deepEqual(e, { count: 2, stakedUsd: 5, valueUsd: 7, pnlUsd: 2, unknown: 1 })
})
