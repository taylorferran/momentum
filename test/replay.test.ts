import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fixtureSchema } from '../lib/replay/fixture'
import { ReplayEngine } from '../lib/replay/engine'
import { exposure } from '../lib/model/exposure'
import { diff, applyPatch } from '../lib/model/diff'
import type { ViewState } from '../lib/model/types'

const fixture = fixtureSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/replay-nfl-kc-buf.json', import.meta.url), 'utf8')))
const GAME = fixture.focusGameId
const at = (t: number) => { const e = new ReplayEngine(fixture); e.seek(t * 1000); return e }

test('the game starts with positions on two venues and a P&L', () => {
  const r = at(0).records(GAME)
  const mine = Object.values(r.positions).filter((p) => p.gameId === GAME)
  assert.deepEqual([...new Set(mine.map((p) => p.venue))].sort(), ['polymarket', 'world'])
  const e = exposure(mine)
  assert.equal(e.unknown, 0)
  assert.ok(e.pnlUsd !== null && Number.isFinite(e.pnlUsd))
})

test('the World price moves after the touchdown', () => {
  const p = (t: number) => at(t).records(GAME).markets['world:DEMO-GAME-BUF']!.yesPrice!
  assert.ok(p(57) - p(50) > 0.1)
})

test('seeking is deterministic, backwards too', () => {
  const a = at(100)
  const b = at(0)
  for (let t = 1; t <= 100; t++) b.seek(t * 1000)
  assert.deepEqual(a.records(GAME), b.records(GAME))
  b.seek(150_000)
  b.seek(100_000)
  assert.deepEqual(a.records(GAME), b.records(GAME))
  b.restart()
  assert.deepEqual(b.records(GAME), at(0).records(GAME))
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
