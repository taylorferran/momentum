// How long a goal takes to reach the chain, measured from the goal itself rather
// than from when the bot first saw it. Puts each goal the bot recorded
// (.cache/goals.jsonl) against the scoreboard's own time for that scoring play
// (ESPN stamps every play with the wall clock), and prints, per goal:
//
//   play         ESPN's time for the scoring play
//   detected     when the first source showed it to the bot, and which source
//   source delay detected minus play: the sources' own lag, which no code here can shorten
//   on chain     when the play transaction landed
//   total        on chain minus the goal: goal to broadcast
//
//   pnpm goal:clock [game-id]
//
// Reads only. ESPN's stamp is the best public reference there is, not an official one,
// and it can be late itself: on 2026-12-06 the market moved a minute before ESPN
// showed the goal. So the goal happened no later than the earlier of ESPN's stamp and
// our detection, and "total" counts from that: it is a floor, never flattered.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

process.env.DATA_MODE = 'live'

interface GoalRec {
  game: string; score: string; scorer: 'home' | 'away'; source: string; seenAt: string
  sentMs: number | null; onChainMs: number | null; triggers: number; fired: number; filled: number | null
}

const s = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`)
const hms = (ms: number) => new Date(ms).toISOString().slice(11, 19)

async function main() {
  const only = process.argv[2]
  const file = path.join(process.cwd(), '.cache', 'goals.jsonl')
  if (!existsSync(file)) throw new Error(`No goals yet: the bot writes ${file} as it acts on them`)
  const recs = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as GoalRec)
    .filter((r) => !only || r.game === only)
  if (!recs.length) throw new Error(only ? `No goals recorded for ${only}` : 'No goals recorded')

  const espn = await import('../lib/adapters/espn')
  const byGame = new Map<string, GoalRec[]>()
  for (const r of recs) byGame.set(r.game, [...(byGame.get(r.game) ?? []), r])
  const totals: number[] = [], delays: number[] = []

  for (const [id, list] of byGame) {
    const [league, y, m, d, away, home] = id.split('-')
    const board = (await espn.fetchScoreboard(league as 'nfl' | 'epl', `${y}-${m}-${d}`)).find((g) => g.away.code === away && g.home.code === home)
    if (!board) { console.log(`\n${id}: not on ESPN's scoreboard for that date`); continue }
    const plays = (await espn.fetchDetail(board)).plays.filter((p) => p.scoring)
    console.log(`\n${id}`)
    console.log('  score  play      detected  by                     source delay  on chain  total')
    for (const r of list.sort((a, b) => a.seenAt.localeCompare(b.seenAt))) {
      const [h, a] = r.score.split('-').map(Number)
      // The scoring play that made this score. A pretend goal from the drill has none.
      const play = plays.find((p) => p.home === h && p.away === a)
      const seen = Date.parse(r.seenAt)
      const chain = r.onChainMs === null ? null : seen + r.onChainMs
      const at = play ? Date.parse(play.at) : null
      const delay = at === null ? null : seen - at
      const goal = at === null ? null : Math.min(at, seen)
      const total = goal === null || chain === null ? null : chain - goal
      if (delay !== null && delay >= 0) delays.push(delay)
      if (total !== null) totals.push(total)
      const lag = delay === null ? '-' : delay < 0 ? `${s(-delay)} before ESPN` : s(delay)
      console.log(`  ${r.score.padEnd(6)} ${at === null ? '-'.padEnd(8) : hms(at)}  ${hms(seen)}  ${r.source.padEnd(22)} ${lag.padStart(12)}  ${chain === null ? '-'.padEnd(8) : hms(chain)}  ${s(total).padStart(6)}${play ? '' : '  (no scoring play on ESPN: a drill?)'}`)
    }
  }
  const mid = (xs: number[]) => xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : null
  console.log(`\n${totals.length} goals timed. Median source delay ${s(mid(delays))} (where ESPN was first), median goal to chain at least ${s(mid(totals))}.`)
  console.log('From detection to chain is ours; from the goal to detection is the sources\'.')
}

main().catch((e: Error) => { console.error(e.message); process.exit(1) })
