// Runs the live hub for a few seconds against the real APIs and prints what it
// matched. Reads only. `pnpm check:live [wallet]`

process.env.DATA_MODE = 'live'

async function main() {
  const { LiveHub } = await import('../lib/server/live')
  const { isWallet, env } = await import('../lib/server/env')
  const wallet = isWallet(process.argv[2]) ? process.argv[2] : env.demoWallet
  const hub = new LiveHub()
  const stop = [hub.watchSlate(), ...(wallet ? [hub.watchWallet(wallet, null)] : [])]
  // World's first load reads about 8,000 mints through the public RPC.
  const give = Date.now() + 120_000
  while (Date.now() < give && hub.statuses(null).some((s) => s.state === 'loading')) await wait(1_000)
  await wait(6_000)

  const slate = hub.records(null, wallet)
  const games = Object.values(slate.games).sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  console.log(`\n${games.length} games`)
  for (const g of games) {
    const on = (g.venues ?? []).join(' + ')
    console.log(`  ${g.id.padEnd(28)} ${g.status.padEnd(9)} ${g.startsAt.slice(0, 16)}${g.startApprox ? '~' : ' '} ${on}${g.score ? `  ${g.score.away}-${g.score.home} ${g.score.period ?? ''} ${g.score.clock ?? ''}` : ''}`)
  }

  const asked = process.argv[3]
  const pick = games.find((g) => g.id === asked) ?? games.find((g) => g.externalIds.mentionedMarketIds.length) ?? games.find((g) => g.status === 'live') ?? games[0]
  if (pick) {
    stop.push(hub.watchGame(pick.id))
    await wait(Number(process.argv[4] ?? 60) * 1000)
    const r = hub.records(pick.id, wallet)
    console.log(`\n${pick.id}`)
    for (const v of ['mentioned', 'world', 'polymarket', 'kalshi']) {
      const list = Object.values(r.markets).filter((m) => m.venue === v)
      console.log(`  ${v}: ${list.length} markets`)
      for (const m of list.slice(0, 14)) console.log(`    ${m.kind.padEnd(7)} ${m.title.padEnd(36)} ${m.yesPrice?.toFixed(3) ?? '-'} ${m.status} ${m.product ?? ''}${m.byTeam ? ' by team' : ''}${m.matched ? ` [${m.matched}]` : ''}${m.thin ? ' thin' : ''}${m.openInterest ? ` $${m.openInterest.toFixed(2)} in play` : ''}${m.pricedAt ? ` ${m.pricedAt}` : ''}`)
    }
    const events = Object.values(r.events).sort((x, y) => y.at.localeCompare(x.at))
    const kinds: Record<string, number> = {}
    for (const e of events) kinds[`${e.source} ${e.kind}`] = (kinds[`${e.source} ${e.kind}`] ?? 0) + 1
    console.log(`  feed: ${events.length}`, kinds)
    for (const e of events.slice(0, 25)) console.log(`    ${e.at.slice(5, 16)} ${e.source}/${e.kind} ${e.title.slice(0, 90)}${e.detail ? ` (${e.detail.slice(0, 40)})` : ''}${e.amount !== undefined ? ` ${e.amount.toFixed(2)}` : ''}`)
    const keys: Record<string, number> = {}
    for (const p of Object.values(r.series)) keys[p.key] = (keys[p.key] ?? 0) + p.pts.length
    console.log('  lines', keys)
    console.log('  info', JSON.stringify(r.info[pick.id])?.slice(0, 700))
    for (const i of Object.values(r.intel)) console.log('  intel', i.label, JSON.stringify({ player: i.player, past: i.past, rate: i.rate }), i.headlines.map((h) => h.title.slice(0, 70)))
    console.log(`  chat: ${Object.keys(r.chat).length}`)
    const { sameBets } = await import('../lib/model/compare')
    for (const b of sameBets(r.games[pick.id]!, Object.values(r.markets), r.info[pick.id]?.book ?? null).slice(0, 8)) console.log('  same bet', b.title, b.quotes.map((q) => `${q.source} ${q.price.toFixed(3)}`).join(', '))
    const { movers } = await import('../lib/model/affects')
    for (const m of movers(Object.values(r.markets)).slice(0, 5)) console.log('  mover', m.market.title, m.change.toFixed(3), m.market.base)
    console.log(`  full state ${Math.round(JSON.stringify(r).length / 1024)} KB, tv ${r.games[pick.id]!.tv?.join(', ')}`)
    for (const w of Object.values(r.words)) console.log(`  word ${w.label}: ${w.status}`)
  }
  const ps = Object.values(hub.records(pick?.id ?? null, wallet).positions)
  console.log(`\n${ps.length} positions for ${wallet ?? 'no wallet'}`)
  for (const p of ps.slice(0, 12)) console.log(`  ${p.venue} ${p.marketTitle} ${p.side} ${p.contracts} cost ${p.costUsd} value ${p.valueUsd} ${p.status} game ${p.gameId} ${p.note ?? ''}`)

  console.log('\nSources')
  for (const s of hub.statuses(wallet)) console.log(`  ${s.label}: ${s.state}${s.detail ? ` (${s.detail})` : ''}`)
  stop.forEach((s) => s())
  process.exit(0)
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
void main()

export {}
