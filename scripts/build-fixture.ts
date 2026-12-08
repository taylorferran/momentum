// Writes fixtures/replay-nfl-kc-buf.json: the SCRIPTED demo game. The matchup,
// score and prices are invented, every matchup on its slate is off the real
// calendar for those days, and the UI labels it as scripted. `pnpm record` makes a
// fixture from a real game instead.

import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fixtureSchema, type Fixture, type FixtureEvent } from '../lib/replay/fixture'
import { teamByCode } from '../lib/matching/teams'
import type { LeagueId } from '../lib/model/types'

const T = (l: LeagueId, c: string) => teamByCode(l, c)!
const FOCUS = 'nfl-2026-12-06-kc-buf'
const S = 1000

const game = (id: string, league: LeagueId, away: string, home: string, startsAt: string, extra: object = {}) => ({
  id, league, away: T(league, away), home: T(league, home), startsAt, status: 'scheduled' as const,
  externalIds: { jupiterEventIds: [] }, ...extra,
})

const games: Fixture['games'] = [
  game(FOCUS, 'nfl', 'kc', 'buf', '2026-12-06T21:25:00.000Z', {
    status: 'live', score: { away: 20, home: 17, period: 'Q4', clock: '6:12', possession: 'home' },
  }),
  game('nfl-2026-12-06-lv-ind', 'nfl', 'lv', 'ind', '2026-12-06T21:05:00.000Z', {
    status: 'live', score: { away: 13, home: 24, period: 'Q4', clock: '3:40', possession: 'away' },
  }),
  game('nfl-2026-12-06-bal-nyj', 'nfl', 'bal', 'nyj', '2026-12-07T01:20:00.000Z'),
  game('nfl-2026-12-07-nyg-sea', 'nfl', 'nyg', 'sea', '2026-12-08T01:15:00.000Z'),
]

const URL_OF = { world: 'https://world.xyz', polymarket: 'https://jup.ag/prediction', kalshi: 'https://kalshi.com/markets/kxnflgame' }
const outside = (
  venue: 'world' | 'polymarket' | 'kalshi', id: string, gameId: string, kind: 'winner' | 'spread' | 'total' | 'prop',
  title: string, p: number, volume: number, side: Pick<Fixture['markets'][number], 'pick' | 'line'> = {},
): Fixture['markets'][number] => ({
  id: `${venue}:${id}`, venue, gameId, kind, title, yesPrice: p, noPrice: venue === 'polymarket' ? null : round(1 - p),
  volume, status: 'open', outcome: null, url: URL_OF[venue], ...side,
})
const round = (n: number) => Math.round(n * 1000) / 1000

const K = { buf: 'world:DEMO-GAME-BUF', kc: 'world:DEMO-GAME-KC', over: 'world:DEMO-TOTAL-44', spread: 'world:DEMO-SPREAD-BUF3' }
const P = { buf: 'polymarket:DEMO-ML-BUF', kc: 'polymarket:DEMO-ML-KC', under: 'polymarket:DEMO-U475', kcSpread: 'polymarket:DEMO-KC25' }

const markets: Fixture['markets'] = [
  outside('world', 'DEMO-GAME-BUF', FOCUS, 'winner', 'BUF Bills win', 0.38, 842_000, { pick: 'home' }),
  outside('world', 'DEMO-GAME-KC', FOCUS, 'winner', 'KC Chiefs win', 0.62, 911_000, { pick: 'away' }),
  outside('world', 'DEMO-TOTAL-44', FOCUS, 'total', 'KC@BUF Over 43.5', 0.46, 120_400, { pick: 'over', line: 43.5 }),
  outside('world', 'DEMO-SPREAD-BUF3', FOCUS, 'spread', 'BUF Bills -2.5', 0.31, 64_300, { pick: 'home', line: -2.5 }),
  outside('polymarket', 'DEMO-ML-BUF', FOCUS, 'winner', 'Bills win', 0.385, 508_000, { pick: 'home' }),
  outside('polymarket', 'DEMO-ML-KC', FOCUS, 'winner', 'Chiefs win', 0.615, 508_000, { pick: 'away' }),
  outside('polymarket', 'DEMO-U475', FOCUS, 'total', 'Under 47.5', 0.66, 38_900, { pick: 'under', line: 47.5 }),
  outside('polymarket', 'DEMO-KC25', FOCUS, 'spread', 'Chiefs -2.5', 0.49, 71_200, { pick: 'away', line: -2.5 }),
  outside('kalshi', 'KXNFLGAME-26DEC06KCBUF-BUF', FOCUS, 'winner', 'Buffalo Bills win', 0.39, 315_000, { pick: 'home' }),
  outside('kalshi', 'KXNFLGAME-26DEC06KCBUF-KC', FOCUS, 'winner', 'Kansas City Chiefs win', 0.6, 315_000, { pick: 'away' }),
  outside('world', 'DEMO2-GAME-IND', 'nfl-2026-12-06-lv-ind', 'winner', 'IND Colts win', 0.93, 402_000, { pick: 'home' }),
  outside('polymarket', 'DEMO2-ML-LV', 'nfl-2026-12-06-lv-ind', 'winner', 'Raiders win', 0.075, 260_000, { pick: 'away' }),
  outside('polymarket', 'DEMO3-ML-SEA', 'nfl-2026-12-07-nyg-sea', 'winner', 'Seahawks win', 0.57, 93_000, { pick: 'home' }),
]

const holdings: Fixture['holdings'] = [
  { id: 'h4', marketId: K.buf, side: 'yes', contracts: 60, costUsd: 25.8 },
  { id: 'h5', marketId: K.over, side: 'yes', contracts: 40, costUsd: 18 },
  { id: 'h6', marketId: P.kcSpread, side: 'yes', contracts: 25, costUsd: 12.75 },
  { id: 'h7', marketId: 'world:DEMO2-GAME-IND', side: 'yes', contracts: 30, costUsd: 17.4 },
  { id: 'h8', marketId: 'polymarket:DEMO3-ML-SEA', side: 'yes', contracts: 20, costUsd: 10.8 },
]

const ev: FixtureEvent[] = []
const score = (s: number, away: number, home: number, period: string, clock: string, possession?: 'home' | 'away', status: 'live' | 'final' = 'live') =>
  ev.push({ t: s * S, type: 'score', gameId: FOCUS, status, score: { away, home, period, clock, ...(possession ? { possession } : {}) } })
// Score
score(8, 20, 17, 'Q4', '5:58', 'home')
score(20, 20, 17, 'Q4', '5:24', 'home')
score(38, 20, 17, 'Q4', '4:22', 'home')
score(54, 20, 23, 'Q4', '3:12', 'home')
score(58, 20, 24, 'Q4', '3:12', 'away')
score(80, 20, 24, 'Q4', '2:31', 'away')
score(90, 20, 24, 'Q4', '2:00', 'away')
score(110, 20, 24, 'Q4', '1:20', 'away')
score(116, 20, 24, 'Q4', '1:12', 'home')
score(138, 20, 24, 'Q4', '0:40', 'home')
score(158, 20, 24, 'Final', '0:00', undefined, 'final')

// Outside prices: key levels, linearly joined with small seeded noise.
let seed = 7
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5
const path2 = (id: string, kalshi: boolean, pts: [number, number][], noise = 0.012) => {
  for (let i = 0; i < pts.length - 1; i++) {
    const [t0, p0] = pts[i]!, [t1, p1] = pts[i + 1]!
    for (let t = t0; t < t1; t += 4) {
      const p = Math.min(0.99, Math.max(0.01, p0 + ((p1 - p0) * (t - t0)) / (t1 - t0) + rnd() * noise))
      const yes = round(Math.round(p * 100) / 100)
      ev.push({ t: t * S, type: 'price', marketId: id, yes, no: kalshi ? round(1 - yes) : null })
    }
  }
}
const win: [number, number][] = [[3, 0.38], [20, 0.42], [38, 0.5], [53, 0.56], [54, 0.74], [80, 0.67], [110, 0.58], [115, 0.57], [116, 0.95], [138, 0.98], [157, 0.99]]
path2(K.buf, true, win)
path2(K.kc, true, win.map(([t, p]) => [t, 1 - p]))
path2(P.buf, false, win)
path2(P.kc, false, win.map(([t, p]) => [t, 1 - p]))
path2('kalshi:KXNFLGAME-26DEC06KCBUF-BUF', true, win.map(([t, p]) => [t, Math.min(0.99, p + 0.01)]))
path2('kalshi:KXNFLGAME-26DEC06KCBUF-KC', true, win.map(([t, p]) => [t, Math.max(0.01, 0.98 - p)]))
path2(P.kcSpread, false, [[3, 0.49], [53, 0.4], [54, 0.2], [110, 0.28], [116, 0.03], [157, 0.01]])
path2(K.spread, true, [[3, 0.31], [53, 0.4], [54, 0.62], [110, 0.5], [116, 0.93], [157, 0.99]])
path2(K.over, true, [[3, 0.46], [53, 0.6], [54, 0.97], [60, 0.99], [157, 0.99]])
path2(P.under, false, [[3, 0.66], [53, 0.58], [54, 0.52], [110, 0.55], [116, 0.9], [157, 0.99]])
path2('world:DEMO2-GAME-IND', true, [[3, 0.93], [60, 0.96], [150, 0.99]])
path2('polymarket:DEMO2-ML-LV', false, [[3, 0.075], [60, 0.04], [150, 0.01]])
ev.push({ t: 60 * S, type: 'score', gameId: 'nfl-2026-12-06-lv-ind', status: 'live', score: { away: 13, home: 24, period: 'Q4', clock: '1:58', possession: 'home' } })
ev.push({ t: 130 * S, type: 'score', gameId: 'nfl-2026-12-06-lv-ind', status: 'final', score: { away: 13, home: 24, period: 'Final', clock: '0:00' } })

// Full time: everything settles
const done: [string, boolean][] = [
  [K.buf, true], [K.kc, false], [K.over, true], [K.spread, true],
  [P.buf, true], [P.kc, false], [P.under, true], [P.kcSpread, false],
  ['kalshi:KXNFLGAME-26DEC06KCBUF-BUF', true], ['kalshi:KXNFLGAME-26DEC06KCBUF-KC', false],
]
for (const [id, outcome] of done) ev.push({ t: 164 * S, type: 'resolve', marketId: id, outcome })
ev.push({ t: 134 * S, type: 'resolve', marketId: 'world:DEMO2-GAME-IND', outcome: true })
ev.push({ t: 134 * S, type: 'resolve', marketId: 'polymarket:DEMO2-ML-LV', outcome: false })

const fixture = fixtureSchema.parse({
  version: 1, title: 'Chiefs at Bills, final six minutes', kind: 'scripted',
  startIso: '2026-12-07T00:10:00.000Z', durationMs: 175 * S, mockAtMs: 70 * S, focusGameId: FOCUS,
  games, markets, holdings, events: ev.sort((a, b) => a.t - b.t),
} satisfies Fixture)

const file = path.join(import.meta.dirname, '..', 'fixtures', 'replay-nfl-kc-buf.json')
writeFileSync(file, JSON.stringify(fixture, null, 1) + '\n')
console.log(`Wrote ${file}: ${fixture.events.length} events over ${fixture.durationMs / S}s`)
