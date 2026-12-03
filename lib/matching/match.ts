// Turning each venue's naming into one Game. Pure. Order of trust: a manual
// override, then identifiers carrying both teams and the date, then rules
// (same league, both teams, start within 24h). Anything else stays unmatched.

import type { Game, LeagueId, Team } from '../model/types'
import { homeFirst, resolveTeam, resolveWorldTeam, splitTeamPair, LEAGUES } from './teams'

export const MATCH_WINDOW_MS = 24 * 3600_000

/** Calendar date in New York, where every US league schedules its games. */
export function etDate(iso: string | number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso))
}

export function gameId(league: LeagueId, startsAt: string, away: Team, home: Team): string {
  return `${league}-${etDate(startsAt)}-${away.code}-${home.code}`
}

/**
 * Polymarket game slug, "nfl-car-tb-2026-12-01": away then home. The slug's date
 * is UTC for some leagues and ET for others, so callers take the date from the
 * event's start time, never from here.
 */
export function parsePolymarketSlug(slug: string): { league: LeagueId; away: Team; home: Team } | null {
  const m = /^([a-z]+)-([a-z0-9]+)-([a-z0-9]+)-\d{4}-\d{2}-\d{2}$/.exec(slug)
  if (!m || !LEAGUES.includes(m[1] as LeagueId)) return null
  const league = m[1] as LeagueId
  const first = resolveTeam(league, m[2]!)
  const second = resolveTeam(league, m[3]!)
  if (!first || !second || first.code === second.code) return null
  return homeFirst(league) ? { league, home: first, away: second } : { league, away: first, home: second }
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

export interface KalshiRef {
  league: LeagueId
  series: string
  /** ET date from the ticker. */
  date: string
  away: Team
  home: Team
  /** "26DEC03KCLAR", shared by the game, spread and total series. */
  suffix: string
}

/** "KXNFLGAME-26DEC03KCLAR" or a market ticker under it. */
export function parseKalshiTicker(ticker: string): KalshiRef | null {
  const m = /^(KX([A-Z]+?)(?:GAME|SPREAD|TOTAL))-((\d{2})([A-Z]{3})(\d{2})([A-Z0-9]{4,8}))(?:-|$)/.exec(ticker)
  if (!m) return null
  const league = m[2]!.toLowerCase() as LeagueId
  if (!LEAGUES.includes(league)) return null
  const month = MONTHS.indexOf(m[5]!)
  if (month < 0) return null
  const pair = splitTeamPair(league, m[7]!)
  if (!pair) return null
  return {
    league, series: m[1]!, suffix: m[3]!,
    date: `20${m[4]}-${String(month + 1).padStart(2, '0')}-${m[6]}`,
    away: pair[0], home: pair[1],
  }
}

/** "Memphis Grizzlies @ Philadelphia 76ers" / "A vs B" / "A vs. B" in one league. */
export function parseTitle(league: LeagueId, title: string): [Team, Team] | null {
  const parts = title.split(/\s+(?:@|at|vs\.?|v\.?)\s+/i)
  if (parts.length !== 2) return null
  const a = resolveTeam(league, parts[0]!.replace(/^.*\bduring\s+/i, ''))
  const b = resolveTeam(league, parts[1]!.replace(/[?!.].*$/, '').replace(/\s*\(.*$/, ''))
  return a && b && a.code !== b.code ? [a, b] : null
}

export type WorldName =
  | { kind: 'total'; league: LeagueId; away: Team; home: Team; line: number; side: 'yes' | 'no' }
  | { kind: 'winner' | 'spread'; league: LeagueId; team: Team; line: number | null; side: 'yes' | 'no' }

/**
 * A World outcome token's on-chain name. Totals name both teams ("BUF@NE Over
 * 43.5 (Yes)"); winners and spreads name one ("KC Chiefs -6.5 (Yes)") and no
 * date, so on their own they don't say which game. Null for everything else
 * World lists (crypto, politics, colleges, leagues this app doesn't cover).
 */
export function parseWorldName(name: string): WorldName | null {
  const m = /^(.+) \((Yes|No)\)$/.exec(name.trim())
  if (!m) return null
  const side = m[2] === 'Yes' ? 'yes' : 'no'
  const total = /^([A-Z]{2,3})@([A-Z]{2,3}) Over (\d+(?:\.\d+)?)$/.exec(m[1]!)
  if (total) {
    const line = Number(total[3])
    // The codes overlap across leagues; the size of the line doesn't.
    const league: LeagueId | null = line < 13 ? 'nhl' : line > 25 && line < 80 ? 'nfl' : line > 150 ? 'nba' : null
    const away = league && resolveTeam(league, total[1]!)
    const home = league && resolveTeam(league, total[2]!)
    return league && away && home ? { kind: 'total', league, away, home, line, side } : null
  }
  const spread = /^(.+?) ([+-]\d+(?:\.\d+)?)$/.exec(m[1]!)
  const hit = resolveWorldTeam(spread ? spread[1]! : m[1]!)
  if (!hit) return null
  return { kind: spread ? 'spread' : 'winner', ...hit, line: spread ? Number(spread[2]) : null, side }
}

/** The one game with both teams starting within the window. Null if none or several. */
export function findGame(
  games: Iterable<Game>,
  q: { league: LeagueId; teams: [Team, Team]; startsAt?: string | null; date?: string | null },
): Game | null {
  const want = new Set(q.teams.map((t) => t.code))
  const hits: Game[] = []
  for (const g of games) {
    if (g.league !== q.league || !want.has(g.home.code) || !want.has(g.away.code)) continue
    if (q.date && etDate(g.startsAt) !== q.date) continue
    if (q.startsAt && Math.abs(Date.parse(g.startsAt) - Date.parse(q.startsAt)) > MATCH_WINDOW_MS) continue
    if (!q.date && !q.startsAt) continue
    hits.push(g)
  }
  return hits.length === 1 ? hits[0]! : null
}
