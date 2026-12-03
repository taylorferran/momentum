// Which game a World winner token is for, from when it was listed. Pure.
//
// The token names a team and no date, but World lists a game's winner about eight
// days ahead. Checked on mainnet 2026-12-01: on eight teams the token listed eight
// days before a game traded within 4 cents of that game's Polymarket price, and
// the next night's token matched the next night's game.

const DAY = 24 * 3600_000
const LEAD = 8 * DAY
/** Nearest game must be this close to eight days out when a team has several. */
const TOLERANCE = 0.45 * DAY
/** Last night's token is nine days from tonight's game, so this stops short of it. */
const MIN = 7.1 * DAY
const MAX = 8.9 * DAY

const fits = (listedAt: number, startsAt: number) => startsAt - listedAt >= MIN && startsAt - listedAt <= MAX

/** The one item listed for a start time, or null when it could be more than one. */
function only<T>(list: T[], off: (x: T) => number): T | null {
  if (list.length <= 1) return list[0] ?? null
  const near = list.filter((x) => off(x) < TOLERANCE)
  return near.length === 1 ? near[0]! : null
}

/** The token listed for a game starting at `startsAt`. */
export function tokenFor<T extends { listedAt: number }>(tokens: T[], startsAt: number): T | null {
  return only(tokens.filter((t) => fits(t.listedAt, startsAt)), (t) => Math.abs(startsAt - t.listedAt - LEAD))
}

/** The game a token listed at `listedAt` is for. */
export function gameFor<G extends { startsAt: string }>(games: G[], listedAt: number): G | null {
  return only(games.filter((g) => fits(listedAt, Date.parse(g.startsAt))), (g) => Math.abs(Date.parse(g.startsAt) - listedAt - LEAD))
}
