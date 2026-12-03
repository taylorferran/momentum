// Record a real game into a replay fixture: scores, prices, pools, word locks and
// transcript lines, as the live hub sees them.
//
//   pnpm record <game-id> [wallet] [out.json]      Ctrl-C to stop and write
//
// The wallet's positions at the start become the replay's holdings (only those
// with a known cost). Then: REPLAY_FIXTURE=<out.json> pnpm dev

import { writeFileSync } from 'node:fs'
import path from 'node:path'

process.env.DATA_MODE = 'live'
const SAMPLE_MS = 1_000
const MAX_MS = 5 * 3600_000

async function main() {
  const [id, a, b] = process.argv.slice(2)
  const { LiveHub } = await import('../lib/server/live')
  const { isWallet, env } = await import('../lib/server/env')
  const { fixtureSchema } = await import('../lib/replay/fixture')
  if (!id) throw new Error('Usage: pnpm record <game-id> [wallet] [out.json]')
  const wallet = isWallet(a) ? a : env.demoWallet
  const out = path.basename((isWallet(a) ? b : a) ?? `recorded-${id}.json`)

  const hub = new LiveHub()
  hub.watchSlate()
  if (wallet) hub.watchWallet(wallet, null)
  console.log('Waiting for the slate')
  const give = Date.now() + 60_000
  while (!hub.records(null, null).games[id]) {
    if (Date.now() > give) throw new Error(`${id} is not on the slate (pnpm check:live lists the ids)`)
    await wait(1_000)
  }
  hub.watchGame(id)
  await wait(20_000)

  const first = structuredClone(hub.records(id, wallet))
  const started = Date.now()
  const markets = new Map(Object.values(first.markets).map((m) => [m.id, m]))
  const events: import('../lib/replay/fixture').FixtureEvent[] = []
  const seenLines = new Set(Object.keys(first.lines))
  let prev = first
  console.log(`Recording ${id}: ${markets.size} markets, ${Object.keys(first.positions).length} positions`)

  const sample = () => {
    const t = Date.now() - started
    const now = structuredClone(hub.records(id, wallet))
    const g = now.games[id], og = prev.games[id]
    if (g?.score && JSON.stringify([g.score, g.status]) !== JSON.stringify([og?.score, og?.status])) {
      events.push({ t, type: 'score', gameId: id, score: g.score, status: g.status })
    }
    for (const m of Object.values(now.markets)) {
      // A market that only appeared later has no starting state to replay from.
      if (!markets.has(m.id)) continue
      const o = prev.markets[m.id]
      if (!o) continue
      if (m.amm && o.amm && (m.amm.yesQty !== o.amm.yesQty || m.amm.noQty !== o.amm.noQty)) {
        events.push({ t, type: 'amm', marketId: m.id, yesQty: m.amm.yesQty, noQty: m.amm.noQty })
      } else if (!m.amm && m.yesPrice !== null && m.yesPrice !== o.yesPrice && m.status !== 'resolved') {
        events.push({ t, type: 'price', marketId: m.id, yes: m.yesPrice, no: m.noPrice })
      }
      const w = now.words[m.id], ow = prev.words[m.id]
      const hit = (s?: string) => s === 'heard' || s === 'locked' || s === 'said'
      if (w && hit(w.status) && !hit(ow?.status)) events.push({ t, type: 'lock', marketId: m.id, snippet: w.snippet, clock: w.clock })
      if (m.status === 'closed' && o.status === 'open') events.push({ t, type: 'close', marketId: m.id })
      if (m.status === 'resolved' && o.status !== 'resolved' && m.outcome !== null) events.push({ t, type: 'resolve', marketId: m.id, outcome: m.outcome })
    }
    for (const l of Object.values(now.lines).sort((x, y) => x.seq - y.seq)) {
      if (seenLines.has(l.id)) continue
      seenLines.add(l.id)
      events.push({ t, type: 'line', gameId: id, text: l.text, clock: l.clock })
    }
    // Keep the last known record of anything momentarily missing from a poll.
    prev = { ...now, markets: { ...prev.markets, ...now.markets }, words: { ...prev.words, ...now.words } }
  }
  const timer = setInterval(sample, SAMPLE_MS)

  let saved = false
  const finish = () => {
    if (saved) return
    saved = true
    clearInterval(timer)
    const durationMs = Math.max(Date.now() - started, 1_000)
    const fixture = fixtureSchema.parse({
      version: 1, kind: 'recorded', title: `${first.games[id]!.away.short} at ${first.games[id]!.home.short}`,
      startIso: new Date(started).toISOString(), durationMs, mockAtMs: Math.floor(durationMs / 2), focusGameId: id,
      games: [first.games[id]], markets: [...markets.values()],
      holdings: Object.values(first.positions)
        .filter((p) => p.gameId === id && p.costUsd !== null && p.contracts > 0 && markets.has(p.marketId))
        .map((p) => ({ id: p.id, marketId: p.marketId, side: p.side, contracts: p.contracts, costUsd: p.costUsd })),
      events,
    })
    const file = path.join(import.meta.dirname, '..', 'fixtures', out)
    writeFileSync(file, JSON.stringify(fixture) + '\n')
    console.log(`\nWrote ${file}: ${events.length} events over ${Math.round(durationMs / 1000)}s`)
    process.exit(0)
  }
  process.on('SIGINT', finish)
  process.on('SIGTERM', finish)
  setTimeout(finish, MAX_MS)
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
main().catch((e: Error) => { console.error(e.message); process.exit(1) })
