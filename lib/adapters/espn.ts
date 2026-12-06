// SERVER-ONLY. ESPN's public scoreboard and game pages (no key). Undocumented and
// not licensed for a product: fine for a demo, replaced before a public launch.
// Everything is optional here: without it the app still has Jupiter's scores.
//
// Verified 2026-12-01:
//  - A scoreboard takes one `dates=YYYYMMDD` (the New York date), not a range.
//  - Plays carry `wallclock`, but some NHL games stamp venue-local time as UTC, so
//    a time outside the game is refused (`playTime`).

import { z } from 'zod'
import type { BookLine, GameScore, Injury, LeagueId, Team } from '../model/types'
import { fair, impliedFromAmerican } from '../model/compare'
import { resolveTeam } from '../matching/teams'
import { getJson, RateGate } from '../server/http'

const BASE = 'https://site.api.espn.com/apis/site/v2/sports'
const PATH: Record<LeagueId, string> = { nfl: 'football/nfl', nba: 'basketball/nba', nhl: 'hockey/nhl', epl: 'soccer/eng.1' }
const gate = new RateGate(200)
/** The goal watch's own lane, so a slow game summary never holds up a scoreboard read. */
const fastGate = new RateGate(100)

const str = z.string().nullish()
const num = z.union([z.number(), z.string()]).nullish().transform((v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
})

const teamSchema = z.looseObject({ id: z.string(), abbreviation: str, displayName: str })
const statusSchema = z.looseObject({
  displayClock: str, period: z.number().nullish(),
  type: z.looseObject({ state: str, completed: z.boolean().nullish(), shortDetail: str, name: str }),
})

const scoreboard = z.looseObject({
  events: z.array(z.looseObject({
    id: z.string(), date: z.string(),
    competitions: z.array(z.looseObject({
      status: statusSchema.nullish(),
      competitors: z.array(z.looseObject({
        homeAway: z.string(), score: z.union([z.string(), z.looseObject({})]).nullish(), team: teamSchema,
        records: z.array(z.looseObject({ summary: str, type: str })).nullish(),
      })),
      broadcasts: z.array(z.looseObject({ names: z.array(z.string()).nullish() })).nullish(),
      situation: z.looseObject({
        possession: str,
        lastPlay: z.looseObject({ text: str, probability: z.looseObject({ homeWinPercentage: num }).nullish() }).nullish(),
      }).nullish(),
    })).min(1),
    status: statusSchema.nullish(),
  })),
})

export interface EspnGame {
  eventId: string
  league: LeagueId
  startsAt: string
  home: Team
  away: Team
  homeId: string
  awayId: string
  status: 'scheduled' | 'live' | 'final' | 'off'
  score: GameScore | null
  tv: string[]
  records: { home?: string; away?: string }
  homeWin: number | null
}

const PERIOD: Record<LeagueId, (n: number) => string> = {
  nfl: (n) => (n > 4 ? 'OT' : `Q${n}`),
  nba: (n) => (n > 4 ? (n === 5 ? 'OT' : `${n - 4}OT`) : `Q${n}`),
  nhl: (n) => (n > 3 ? (n === 4 ? 'OT' : 'SO') : `P${n}`),
  epl: () => '',
}

export function parseScoreboard(league: LeagueId, body: z.infer<typeof scoreboard>): EspnGame[] {
  return body.events.flatMap((e): EspnGame[] => {
    const c = e.competitions[0]!
    const side = (s: string) => c.competitors.find((x) => x.homeAway === s)
    const h = side('home'), a = side('away')
    const find = (t: z.infer<typeof teamSchema>) =>
      (t.displayName ? resolveTeam(league, t.displayName) : null) ?? (t.abbreviation ? resolveTeam(league, t.abbreviation) : null)
    const home = h && find(h.team), away = a && find(a.team)
    if (!h || !a || !home || !away) return []
    const st = c.status ?? e.status
    const state = st?.type.state
    const off = /POSTPONED|CANCELED|SUSPENDED|ABANDONED/.test(st?.type.name ?? '')
    const status = off ? 'off' as const : state === 'in' ? 'live' as const : state === 'post' ? 'final' as const : 'scheduled' as const
    const n = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null)
    const hs = n(h.score), as = n(a.score)
    const half = /HALFTIME/.test(st?.type.name ?? '')
    const pos = c.situation?.possession
    return [{
      eventId: e.id, league, startsAt: new Date(e.date).toISOString(), home, away, homeId: h.team.id, awayId: a.team.id, status,
      score: status === 'scheduled' || status === 'off' || hs === null || as === null ? null : {
        home: hs, away: as,
        period: half ? 'Half-time' : st?.period ? PERIOD[league](st.period) || undefined : undefined,
        clock: half ? undefined : st?.displayClock ?? undefined,
        possession: pos === h.team.id ? 'home' : pos === a.team.id ? 'away' : undefined,
      },
      tv: [...new Set((c.broadcasts ?? []).flatMap((b) => b.names ?? []))].slice(0, 3),
      records: { home: h.records?.[0]?.summary ?? undefined, away: a.records?.[0]?.summary ?? undefined },
      homeWin: status === 'live' ? c.situation?.lastPlay?.probability?.homeWinPercentage ?? null : null,
    }]
  })
}

/** One New York date, "2026-12-01". */
export async function fetchScoreboard(league: LeagueId, date: string, lane: 'slow' | 'fast' = 'slow'): Promise<EspnGame[]> {
  const body = await (lane === 'fast' ? fastGate : gate).run(() => getJson(`${BASE}/${PATH[league]}/scoreboard?dates=${date.replace(/-/g, '')}`, scoreboard, lane === 'fast' ? { timeoutMs: 4_000 } : {}))
  return parseScoreboard(league, body)
}

// ── One game ─────────────────────────────────────────────

const clockSchema = z.looseObject({ displayValue: str }).nullish()
const playSchema = z.looseObject({
  id: z.string(), text: str, shortText: str, scoringPlay: z.boolean().nullish(), scoreValue: num,
  homeScore: num, awayScore: num, wallclock: str, modified: str,
  clock: clockSchema, period: z.looseObject({ number: z.number().nullish() }).nullish(),
  type: z.looseObject({ text: str }).nullish(),
})
const oddsSide = z.looseObject({ moneyLine: num, spreadOdds: num }).nullish()

const summarySchema = z.looseObject({
  plays: z.array(playSchema).nullish(),
  keyEvents: z.array(playSchema).nullish(),
  drives: z.looseObject({
    previous: z.array(z.looseObject({ plays: z.array(playSchema).nullish() })).nullish(),
    current: z.looseObject({ plays: z.array(playSchema).nullish() }).nullish(),
  }).nullish(),
  winprobability: z.array(z.looseObject({ homeWinPercentage: num, playId: str })).nullish(),
  injuries: z.array(z.looseObject({
    team: z.looseObject({ id: z.string() }),
    injuries: z.array(z.looseObject({ status: str, date: str, athlete: z.looseObject({ displayName: str }).nullish() })).nullish(),
  })).nullish(),
  lastFiveGames: z.array(z.looseObject({
    team: z.looseObject({ id: z.string() }), events: z.array(z.looseObject({ gameResult: str })).nullish(),
  })).nullish(),
  seasonseries: z.array(z.looseObject({ type: str, summary: str })).nullish(),
  gameInfo: z.looseObject({ venue: z.looseObject({ fullName: str }).nullish() }).nullish(),
  pickcenter: z.array(z.looseObject({
    provider: z.looseObject({ name: str }).nullish(), spread: num, overUnder: num, overOdds: num, underOdds: num,
    homeTeamOdds: oddsSide, awayTeamOdds: oddsSide, drawOdds: z.looseObject({ moneyLine: num }).nullish(),
  })).nullish(),
})
type Summary = z.infer<typeof summarySchema>

export interface Play {
  id: string
  at: string
  text: string
  label: string
  scoring: boolean
  points: number
  home: number
  away: number
  clock: string | undefined
  /** Home side's chance after this play, 0..1. */
  homeWin: number | null
}

export interface GameDetail {
  plays: Play[]
  injuries: Injury[]
  form: { home: string; away: string } | null
  series: string | undefined
  venue: string | undefined
  book: BookLine | null
}

const BEFORE_MS = 20 * 60_000
const AFTER_MS = 6 * 3600_000

/** When a play happened. Null when no stamp on it falls inside the game. */
export function playTime(p: { wallclock?: string | null; modified?: string | null }, startsAt: string): string | null {
  const start = Date.parse(startsAt)
  for (const v of [p.wallclock, p.modified]) {
    const t = v ? Date.parse(v) : NaN
    if (t >= start - BEFORE_MS && t <= start + AFTER_MS) return new Date(t).toISOString()
  }
  return null
}

export function parseSummary(g: Pick<EspnGame, 'league' | 'startsAt' | 'homeId' | 'awayId'>, s: Summary): GameDetail {
  const raw = s.plays?.length ? s.plays
    : s.drives ? [...(s.drives.previous ?? []), ...(s.drives.current ? [s.drives.current] : [])].flatMap((d) => d.plays ?? [])
    : s.keyEvents ?? []
  const win = new Map((s.winprobability ?? []).flatMap((w) => (w.playId && w.homeWinPercentage !== null ? [[w.playId, w.homeWinPercentage] as const] : [])))
  const seen = new Set<string>()
  let home = 0, away = 0
  const plays: Play[] = []
  for (const p of raw) {
    const text = (p.text || p.shortText || p.type?.text || '').replace(/\s+/g, ' ').trim()
    const at = playTime(p, g.startsAt)
    if (seen.has(p.id) || !text || !at) continue
    seen.add(p.id)
    // Soccer events carry the score only in their text ("Coventry City 1, Ipswich Town 0").
    const soccer = g.league === 'epl' ? /[^\d](\d+), [^\d]+ (\d+)\./.exec(text) : null
    home = p.homeScore ?? (soccer ? Number(soccer[1]) : home)
    away = p.awayScore ?? (soccer ? Number(soccer[2]) : away)
    const n = p.period?.number
    const clock = [n ? PERIOD[g.league](n) : '', p.clock?.displayValue ?? ''].filter(Boolean).join(' ') || undefined
    plays.push({
      id: p.id, at, text, label: p.type?.text ?? '', scoring: !!p.scoringPlay, points: p.scoreValue ?? 0, home, away, clock,
      homeWin: win.get(p.id) ?? null,
    })
  }
  plays.sort((a, b) => a.at.localeCompare(b.at))
  const sideOf = (id: string) => (id === g.homeId ? 'home' as const : id === g.awayId ? 'away' as const : null)
  const injuries = (s.injuries ?? []).flatMap((t): Injury[] => {
    const side = sideOf(t.team.id)
    return side ? (t.injuries ?? []).flatMap((i) => (i.athlete?.displayName && i.status
      ? [{ side, name: i.athlete.displayName, status: i.status, at: i.date && Number.isFinite(Date.parse(i.date)) ? new Date(i.date).toISOString() : undefined }] : [])) : []
  })
  const form = { home: '', away: '' }
  for (const t of s.lastFiveGames ?? []) {
    const side = sideOf(t.team.id)
    if (side) form[side] = (t.events ?? []).map((e) => e.gameResult ?? '').filter((r) => /^[WLDT]$/.test(r)).join('')
  }
  return {
    plays, injuries, form: form.home || form.away ? form : null,
    series: s.seasonseries?.find((x) => x.type === 'season')?.summary ?? undefined,
    venue: s.gameInfo?.venue?.fullName ?? undefined,
    book: bookLine(g.league, s.pickcenter?.[0]),
  }
}

function bookLine(league: LeagueId, p: NonNullable<Summary['pickcenter']>[number] | undefined): BookLine | null {
  if (!p) return null
  const home = impliedFromAmerican(p.homeTeamOdds?.moneyLine), away = impliedFromAmerican(p.awayTeamOdds?.moneyLine)
  const drawP = impliedFromAmerican(p.drawOdds?.moneyLine)
  const [h, a, d] = league === 'epl' ? fair([home, away, drawP]) : [...fair([home, away]), null]
  const [sh] = fair([impliedFromAmerican(p.homeTeamOdds?.spreadOdds), impliedFromAmerican(p.awayTeamOdds?.spreadOdds)])
  const [over] = fair([impliedFromAmerican(p.overOdds), impliedFromAmerican(p.underOdds)])
  return {
    provider: p.provider?.name ?? 'Sportsbook', home: h ?? null, away: a ?? null, draw: d ?? null,
    spread: p.spread, spreadHome: sh ?? null, total: p.overUnder, over: over ?? null,
  }
}

export async function fetchDetail(g: EspnGame): Promise<GameDetail> {
  const s = await gate.run(() => getJson(`${BASE}/${PATH[g.league]}/summary?event=${encodeURIComponent(g.eventId)}`, summarySchema, { timeoutMs: 15_000 }))
  return parseSummary(g, s)
}

const athlete = z.looseObject({ fullName: str, displayName: str, lastName: str })
const roster = z.looseObject({
  athletes: z.array(z.union([z.looseObject({ items: z.array(athlete) }), athlete])).nullish(),
})

export interface Player { name: string; last: string }

export async function fetchRoster(league: LeagueId, teamId: string): Promise<Player[]> {
  const r = await gate.run(() => getJson(`${BASE}/${PATH[league]}/teams/${encodeURIComponent(teamId)}/roster`, roster))
  return (r.athletes ?? []).flatMap((a) => ('items' in a && Array.isArray(a.items) ? a.items as z.infer<typeof athlete>[] : [a as z.infer<typeof athlete>]))
    .flatMap((a) => {
      const name = a.displayName ?? a.fullName
      return name ? [{ name, last: a.lastName ?? name.split(' ').at(-1)! }] : []
    })
}

/** The one player a word names, by last or full name. Two with the same name: nobody. */
export function findPlayer(word: string, squads: { side: 'home' | 'away'; players: Player[] }[]): { side: 'home' | 'away'; name: string } | null {
  const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
  const w = norm(word)
  const hits = squads.flatMap((s) => s.players.filter((p) => norm(p.last) === w || norm(p.name) === w).map((p) => ({ side: s.side, name: p.name })))
  return hits.length === 1 ? hits[0]! : null
}

const NOISE = /^(Official Timeout|.*Timeout|Coin Toss|Start Delay|End Delay|Substitution|VAR.*|Kickoff Return.*|.*Challenge.*|.*Review.*|Jumpball)$/i
const NOISE_TEXT = /enters the game|timeout|challenge|instant replay|jump ball|vs\. .* gains possession/i
const SWING = 0.05
const SWING_NBA = 0.045

/**
 * The plays worth a line in a feed. Goals and touchdowns always; in basketball,
 * where somebody scores every 20 seconds, only lead changes late, and plays that
 * moved the win probability. Breaks in play come through as `status`.
 */
export function keyPlays(league: LeagueId, plays: Play[]): { play: Play; kind: 'score' | 'play' | 'status' }[] {
  const out: { play: Play; kind: 'score' | 'play' | 'status' }[] = []
  let prev: Play | null = null
  for (const p of plays) {
    // Skipped without moving on: the swing belongs to the play either side of it.
    if (NOISE.test(p.label) || NOISE_TEXT.test(p.text)) continue
    const status = /^(end (of )?(period|quarter|game|regulation|.*half)|end period|end game|halftime|end of half|two-minute warning|kickoff|start 2nd half|end regular time|period start|period end)$/i.test(p.label)
      || /^(end of the|halftime|first half (begins|ends)|second half (begins|ends))/i.test(p.text)
    const swing = p.homeWin !== null && prev?.homeWin != null ? Math.abs(p.homeWin - prev.homeWin) : 0
    const lead = (x: Play) => Math.sign(x.home - x.away)
    const flipped = prev !== null && lead(p) !== lead(prev) && lead(p) !== 0
    const late = /^(Q4|.*OT)/.test(p.clock ?? '')
    if (status) out.push({ play: p, kind: 'status' })
    else if (league === 'nba') {
      if (swing >= SWING_NBA || (p.scoring && flipped && late)) out.push({ play: p, kind: p.scoring ? 'score' : 'play' })
    } else if (p.scoring) out.push({ play: p, kind: 'score' })
    else if (swing >= SWING) out.push({ play: p, kind: 'play' })
    else if (league === 'epl' && /card|penalty|goal/i.test(p.label)) out.push({ play: p, kind: 'play' })
    prev = p
  }
  return out
}
