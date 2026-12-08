import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('the demo game: start, scores from the buttons and its own, end, settle', async () => {
  // DemoControl keeps its state under the working directory's .cache.
  const dir = mkdtempSync(path.join(tmpdir(), 'demo-'))
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    const m = await import('../lib/server/demo')
    const control = new m.DemoControl()
    const t0 = Date.parse('2026-12-08T12:00:00Z')
    const d = await control.create(async (id) => id.endsWith('kc-buf'), t0)
    assert.match(d.id, /^nfl-2026-12-08-[a-z]+-[a-z]+$/)
    assert.ok(!d.id.endsWith('kc-buf'), 'a pair already on chain is skipped')
    assert.equal(m.stateAt(d, t0 + 60_000).status, 'scheduled')
    assert.throws(() => control.score('home', t0), /Start the game/)

    const kick = t0 + 120_000
    control.start(kick)
    assert.equal(m.stateAt(d, kick + 1000).status, 'live')
    assert.equal(m.stateAt(d, kick + 2 * m.QUARTER_MS + 1000).score.period, 'Halftime')

    // A button touchdown swings the line well its way once the venues catch up, not before.
    const at = kick + 60_000
    control.state!.scores = control.state!.scores.filter((s) => Math.abs(s.at - at) > 5 * 60_000)
    const before = m.homeChance(d, at - 1000)
    control.score('home', at)
    assert.equal(m.homeChance(d, at + 1000), m.homeChance({ ...d, scores: d.scores.filter((s) => s.auto) }, at + 1000), 'the venues reprice after the score')
    assert.ok(m.homeChance(d, at + 6000) - before > 0.15, 'a touchdown moves the line a lot')
    assert.throws(() => control.score('away', at + 2000), /just happened/)

    // The clock's drift for the next window: the swing fading back, inside the program's 5-point cap,
    // and the noise-free line lands on the price to beat when nobody scores.
    const drift = m.demoDrift(d, at + 10_000, 300_000)
    assert.ok(drift < 0 && drift > -0.05, `drift ${drift}`)
    const ahead = d.scores.filter((s) => s.at > at + 10_000 && s.at <= at + 310_000)
    if (!ahead.length) assert.ok(Math.abs(drift) > 0.01)
    assert.equal(m.demoDrift(d, t0, 300_000), 0, 'no drift before kickoff')

    // World trades too: its price is a last trade, never older than 20 s, near the others.
    const live = m.demoMarkets(d, at + 90_000)
    const w = live.find((x) => x.venue === 'world' && x.pick === 'home')!
    const pm = live.find((x) => x.venue === 'polymarket' && x.pick === 'home')!
    assert.equal(w.priceBasis, 'last-trade')
    assert.ok(at + 90_000 - Date.parse(w.pricedAt!) < 20_000)
    assert.ok(Math.abs(w.yesPrice! - pm.yesPrice!) < 0.05)
    assert.equal(live.length, 6)

    // The line keeps moving between scores.
    const ticks = Array.from({ length: 20 }, (_, i) => m.homeChance(d, at + 6 * 60_000 + i * 3000))
    assert.ok(new Set(ticks.map((p) => Math.round(p * 1000))).size > 10)

    control.end(at + 10 * 60_000)
    const fin = m.stateAt(d, at + 10 * 60_000)
    assert.equal(fin.status, 'final')
    assert.notEqual(fin.score.home, fin.score.away, 'no tie at full time')
    const won = fin.score.home > fin.score.away ? 'home' : 'away'
    for (const x of m.demoMarkets(d, at + 11 * 60_000)) assert.equal(x.outcome, x.pick === won)

    // The state round-trips through the bot's file.
    assert.deepEqual(new m.DemoControl().state, control.state)
  } finally {
    process.chdir(cwd)
  }
})
