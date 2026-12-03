// Team identity per league. `code` is ours and goes in game ids; everything a
// venue might call the team resolves to it through resolveTeam().
// Client-safe data.

import type { LeagueId, Team } from '../model/types'

interface TeamDef extends Team {
  aliases: string[]
}

// [code, city, nickname, ...extra aliases]
type Row = [string, string, string, ...string[]]

const NFL: Row[] = [
  ['ari', 'Arizona', 'Cardinals'], ['atl', 'Atlanta', 'Falcons'], ['bal', 'Baltimore', 'Ravens'],
  ['buf', 'Buffalo', 'Bills'], ['car', 'Carolina', 'Panthers'], ['chi', 'Chicago', 'Bears'],
  ['cin', 'Cincinnati', 'Bengals'], ['cle', 'Cleveland', 'Browns'], ['dal', 'Dallas', 'Cowboys'],
  ['den', 'Denver', 'Broncos'], ['det', 'Detroit', 'Lions'], ['gb', 'Green Bay', 'Packers', 'gnb'],
  ['hou', 'Houston', 'Texans'], ['ind', 'Indianapolis', 'Colts'], ['jax', 'Jacksonville', 'Jaguars', 'jac'],
  ['kc', 'Kansas City', 'Chiefs', 'kan'], ['lv', 'Las Vegas', 'Raiders', 'lvr', 'oak'],
  ['lac', 'Los Angeles', 'Chargers', 'la chargers', 'los angeles c'],
  // Polymarket slugs call the Rams "la", Kalshi "lar".
  ['lar', 'Los Angeles', 'Rams', 'la', 'la rams', 'los angeles r'],
  ['mia', 'Miami', 'Dolphins'], ['min', 'Minnesota', 'Vikings'], ['ne', 'New England', 'Patriots', 'nwe'],
  ['no', 'New Orleans', 'Saints', 'nor'], ['nyg', 'New York', 'Giants', 'ny giants', 'new york g'],
  ['nyj', 'New York', 'Jets', 'ny jets', 'new york j'], ['phi', 'Philadelphia', 'Eagles'],
  ['pit', 'Pittsburgh', 'Steelers'], ['sf', 'San Francisco', '49ers', 'sfo', 'niners'],
  ['sea', 'Seattle', 'Seahawks'], ['tb', 'Tampa Bay', 'Buccaneers', 'tam', 'bucs'],
  ['ten', 'Tennessee', 'Titans'], ['was', 'Washington', 'Commanders', 'wsh'],
]

const NBA: Row[] = [
  ['atl', 'Atlanta', 'Hawks'], ['bos', 'Boston', 'Celtics'], ['bkn', 'Brooklyn', 'Nets', 'brk'],
  ['cha', 'Charlotte', 'Hornets', 'cho'], ['chi', 'Chicago', 'Bulls'], ['cle', 'Cleveland', 'Cavaliers', 'cavs'],
  ['dal', 'Dallas', 'Mavericks', 'mavs'], ['den', 'Denver', 'Nuggets'], ['det', 'Detroit', 'Pistons'],
  ['gsw', 'Golden State', 'Warriors', 'gs'], ['hou', 'Houston', 'Rockets'], ['ind', 'Indiana', 'Pacers'],
  ['lac', 'Los Angeles', 'Clippers', 'la clippers', 'los angeles c'],
  ['lal', 'Los Angeles', 'Lakers', 'la lakers', 'los angeles l'],
  ['mem', 'Memphis', 'Grizzlies'], ['mia', 'Miami', 'Heat'], ['mil', 'Milwaukee', 'Bucks'],
  ['min', 'Minnesota', 'Timberwolves', 'wolves'], ['nop', 'New Orleans', 'Pelicans', 'no', 'nor'],
  ['nyk', 'New York', 'Knicks', 'ny'], ['okc', 'Oklahoma City', 'Thunder'], ['orl', 'Orlando', 'Magic'],
  ['phi', 'Philadelphia', '76ers', 'sixers'], ['phx', 'Phoenix', 'Suns', 'pho'],
  ['por', 'Portland', 'Trail Blazers', 'blazers'], ['sac', 'Sacramento', 'Kings'],
  ['sas', 'San Antonio', 'Spurs', 'sa'], ['tor', 'Toronto', 'Raptors'], ['uta', 'Utah', 'Jazz'],
  ['was', 'Washington', 'Wizards', 'wsh'],
]

const NHL: Row[] = [
  ['ana', 'Anaheim', 'Ducks'], ['bos', 'Boston', 'Bruins'], ['buf', 'Buffalo', 'Sabres'],
  ['cgy', 'Calgary', 'Flames', 'cal'], ['car', 'Carolina', 'Hurricanes'], ['chi', 'Chicago', 'Blackhawks'],
  ['col', 'Colorado', 'Avalanche'], ['cbj', 'Columbus', 'Blue Jackets'], ['dal', 'Dallas', 'Stars'],
  ['det', 'Detroit', 'Red Wings'], ['edm', 'Edmonton', 'Oilers'], ['fla', 'Florida', 'Panthers'],
  ['lak', 'Los Angeles', 'Kings', 'la', 'la kings'], ['min', 'Minnesota', 'Wild'],
  ['mtl', 'Montreal', 'Canadiens', 'mon', 'montréal canadiens'], ['nsh', 'Nashville', 'Predators', 'nas'],
  ['njd', 'New Jersey', 'Devils', 'nj'], ['nyi', 'New York', 'Islanders', 'ny islanders'],
  ['nyr', 'New York', 'Rangers', 'ny rangers'], ['ott', 'Ottawa', 'Senators'], ['phi', 'Philadelphia', 'Flyers'],
  ['pit', 'Pittsburgh', 'Penguins'], ['sj', 'San Jose', 'Sharks', 'sjs'], ['sea', 'Seattle', 'Kraken'],
  ['stl', 'St. Louis', 'Blues'], ['tb', 'Tampa Bay', 'Lightning', 'tbl'], ['tor', 'Toronto', 'Maple Leafs'],
  ['uta', 'Utah', 'Mammoth', 'utah'], ['van', 'Vancouver', 'Canucks'],
  ['vgk', 'Vegas', 'Golden Knights', 'las', 'veg', 'las vegas golden knights'],
  ['wsh', 'Washington', 'Capitals', 'was'], ['wpg', 'Winnipeg', 'Jets', 'win'],
]

// Soccer clubs are one name, so the row is [code, full name, short name, ...].
const EPL: Row[] = [
  ['ars', 'Arsenal', 'Arsenal', 'arsenal fc'], ['ast', 'Aston Villa', 'Villa', 'aston villa fc', 'avl'],
  ['bou', 'Bournemouth', 'Bournemouth', 'afc bournemouth'], ['bre', 'Brentford', 'Brentford', 'brentford fc'],
  ['bri', 'Brighton & Hove Albion', 'Brighton', 'brighton & hove albion fc', 'brighton and hove albion', 'bha'],
  ['che', 'Chelsea', 'Chelsea', 'chelsea fc'], ['cov', 'Coventry City', 'Coventry', 'coventry city fc'],
  ['cry', 'Crystal Palace', 'Palace', 'crystal palace fc'], ['eve', 'Everton', 'Everton', 'everton fc'],
  ['ful', 'Fulham', 'Fulham', 'fulham fc'], ['hul', 'Hull City', 'Hull', 'hull city afc'],
  ['ips', 'Ipswich Town', 'Ipswich', 'ipswich town fc'], ['lee', 'Leeds United', 'Leeds', 'leeds united fc'],
  ['liv', 'Liverpool', 'Liverpool', 'liverpool fc'],
  ['mac', 'Manchester City', 'Man City', 'manchester city fc', 'mci'],
  ['mun', 'Manchester United', 'Man United', 'manchester united fc', 'man utd'],
  ['new', 'Newcastle United', 'Newcastle', 'newcastle united fc'],
  ['not', 'Nottingham Forest', 'Forest', 'nottingham forest fc', 'nfo'],
  ['sun', 'Sunderland', 'Sunderland', 'sunderland afc'],
  ['tot', 'Tottenham Hotspur', 'Spurs', 'tottenham', 'tottenham hotspur fc'],
]

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

function build(rows: Row[], clubs = false): { list: TeamDef[]; byAlias: Map<string, TeamDef> } {
  const list = rows.map(([code, city, nick, ...extra]): TeamDef => ({
    code, name: clubs ? city : `${city} ${nick}`, short: nick,
    aliases: [...new Set([code, clubs ? city : `${city} ${nick}`, nick, city, ...extra].map(norm))],
  }))
  // An alias two teams share ("Los Angeles", "New York") names neither.
  const owners = new Map<string, Set<TeamDef>>()
  for (const t of list) for (const a of t.aliases) owners.set(a, (owners.get(a) ?? new Set()).add(t))
  const byAlias = new Map<string, TeamDef>()
  for (const [alias, set] of owners) if (set.size === 1) byAlias.set(alias, [...set][0]!)
  return { list, byAlias }
}

const TABLES: Record<LeagueId, ReturnType<typeof build>> = {
  nfl: build(NFL), nba: build(NBA), nhl: build(NHL), epl: build(EPL, true),
}

export const LEAGUES = Object.keys(TABLES) as LeagueId[]
export const LEAGUE_LABEL: Record<LeagueId, string> = { nfl: 'NFL', nba: 'NBA', nhl: 'NHL', epl: 'Premier League' }

/** Soccer lists the home side first; US leagues list the visitor first. */
export const homeFirst = (league: LeagueId): boolean => league === 'epl'

const toTeam = (t: TeamDef): Team => ({ code: t.code, name: t.name, short: t.short })

/** The one team a venue's text names, or null. Never a best guess. */
export function resolveTeam(league: LeagueId, text: string): Team | null {
  const hit = TABLES[league].byAlias.get(norm(text))
  return hit ? toTeam(hit) : null
}

export function teamByCode(league: LeagueId, code: string): Team | null {
  const hit = TABLES[league].list.find((t) => t.code === code)
  return hit ? toTeam(hit) : null
}

/** Nickname owners across leagues ("Panthers" is an NFL and an NHL team). */
const NICKS = new Map<string, { league: LeagueId; team: TeamDef }[]>()
for (const league of LEAGUES) {
  if (league === 'epl') continue
  for (const team of TABLES[league].list) {
    const k = norm(team.short)
    NICKS.set(k, [...(NICKS.get(k) ?? []), { league, team }])
  }
}

/**
 * World's team naming: "KC Chiefs", "FLA Panthers", "Tottenham Hotspur". The
 * prefix settles a nickname two leagues share; anything else that could be two
 * teams is nobody.
 */
export function resolveWorldTeam(text: string): { league: LeagueId; team: Team } | null {
  const m = /^([A-Z]{2,3}) (.+)$/.exec(text.trim())
  if (m) {
    const owners = NICKS.get(norm(m[2]!)) ?? []
    const hits = owners.length > 1 ? owners.filter((o) => o.team.aliases.includes(norm(m[1]!))) : owners
    return hits.length === 1 ? { league: hits[0]!.league, team: toTeam(hits[0]!.team) } : null
  }
  const club = TABLES.epl.list.find((t) => norm(t.name) === norm(text))
  return club ? { league: 'epl', team: toTeam(club) } : null
}

/** Split Kalshi's glued pair ("CARTB"). Null when more than one split is valid. */
export function splitTeamPair(league: LeagueId, blob: string): [Team, Team] | null {
  const found: [Team, Team][] = []
  for (let i = 2; i <= blob.length - 2; i++) {
    const a = resolveTeam(league, blob.slice(0, i))
    const b = resolveTeam(league, blob.slice(i))
    if (a && b && a.code !== b.code) found.push([a, b])
  }
  return found.length === 1 ? found[0]! : null
}
