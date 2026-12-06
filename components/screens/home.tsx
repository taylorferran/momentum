'use client'

import { useMemo, useState, type ReactNode } from 'react'
import type { FeedEvent, Game, LeagueId, Market, UnifiedPosition, Venue } from '@/lib/model/types'
import { indexPrice, oddsOf } from '@/lib/model/odds'
import { VENUES } from '@/lib/model/types'
import { exposure, worth, type Exposure } from '@/lib/model/exposure'
import { usd } from '@/lib/model/format'
import { homeFirst, LEAGUE_LABEL, LEAGUES } from '@/lib/matching/teams'
import { useLive } from '@/lib/client/live'
import { groupPositions, pickGame, sortGames } from '../Games'
import { WalletPicker } from '../Nav'

export const PITCH = {
  title: 'Trade the momentum',
  /** The word in the title that carries the brand colour. */
  mark: 'momentum',
  /** The punch line: the hook in ink, the promise in grey. */
  hook: 'Don’t bet on the final score.',
  sub: 'Trade every swing of the game.',
  /** What Momentum Markets is: a new market type, momentum rather than outcome. */
  kind: 'A new kind of market',
  sources: 'World, Polymarket and Kalshi',
}

export type Held = ReadonlyMap<string, UnifiedPosition[]>

export interface HomeData {
  games: Game[]
  all: Game[]
  held: Held
  live: Game[]
  next: Game[]
  done: Game[]
  featured: Game | null
  /** The market to trade now: live with a price, else yours, else the next one priced. */
  market: Game | null
  /** Nobody's wallet: tell them what this is for. */
  fresh: boolean
  /** A wallet with nothing on these games. */
  empty: boolean
  loading: boolean
  /** The slate (games and their prices) is still arriving; wallet reads don't count. */
  slateLoading: boolean
  readingWallet: boolean
  positions: UnifiedPosition[]
  e: Exposure
  worth: number
  events: FeedEvent[]
  demo: { gameId: string; title: string } | undefined
  replayMode: boolean
  leagues: LeagueId[]
  league: LeagueId | null
  setLeague: (l: LeagueId | null) => void
  addWallet: () => void
  watchDemo: () => void
  /** Render once: the wallet sheet when it's open. */
  sheet: ReactNode
}

/** Everything a home page shows, worked out once. Call only once the stream is open. */
export function useHome(): HomeData {
  const { state, setReplaying } = useLive()
  const [league, setLeague] = useState<LeagueId | null>(null)
  const [adding, setAdding] = useState(false)
  const base = useMemo(() => {
    const positions = Object.values(state?.positions ?? {})
    const { held } = groupPositions(positions, state?.games ?? {})
    const all = sortGames(Object.values(state?.games ?? {}), held)
    return { positions, held, all }
  }, [state?.positions, state?.games])
  const s = state!
  const games = base.all.filter((g) => !league || g.league === league)
  const live = games.filter((g) => g.status === 'live')
  const heldPositions = [...base.held.values()].flat()
  const demo = s.meta.demo
  return {
    ...base, games, live, league, setLeague,
    next: games.filter((g) => g.status === 'scheduled'),
    done: games.filter((g) => g.status === 'final'),
    featured: pickGame(base.all, base.held, Date.parse(s.meta.serverTime) || undefined),
    market: pickMarket(base.all, base.held, Object.values(s.markets), s.meta.venues.filter((v) => v !== 'mentioned')),
    fresh: s.meta.mode === 'live' && s.meta.walletKind === 'none' && !base.held.size,
    empty: !base.held.size,
    loading: s.meta.sources.some((x) => x.state === 'loading'),
    slateLoading: s.meta.sources.some((x) => !x.id.startsWith('pos-') && x.state === 'loading'),
    readingWallet: s.meta.sources.some((x) => x.id.startsWith('pos-') && x.state === 'loading'),
    e: exposure(heldPositions), worth: worth(heldPositions),
    events: Object.values(s.events).sort((a, b) => b.at.localeCompare(a.at)),
    demo, replayMode: s.meta.mode !== 'live',
    leagues: LEAGUES.filter((l) => base.all.some((g) => g.league === l)),
    addWallet: () => setAdding(true),
    watchDemo: () => { if (demo) setReplaying(true, `/game/${demo.gameId}`) },
    sheet: adding ? <WalletPicker paste onClose={() => setAdding(false)} /> : null,
  }
}

/** The game whose Swing and Perps to put forward: live and priced first, then one you hold, then the next priced. */
export function pickMarket(games: Game[], held: Held, markets: Market[], venues: Venue[]): Game | null {
  const priced = (g: Game) => {
    const o = oddsOf(g, markets, venues)
    return (['home', 'away'] as const).some((r) => indexPrice(o, r, venues))
  }
  const open = games.filter((g) => g.status !== 'final' && priced(g))
  const rank = (g: Game) => (g.status === 'live' ? 0 : 1)
  return [...open].sort((a, b) => rank(a) - rank(b) || Number(held.has(b.id)) - Number(held.has(a.id))
    || Date.parse(a.startsAt) - Date.parse(b.startsAt))[0] ?? null
}

export function byDay(games: Game[]): [string, Game[]][] {
  const out = new Map<string, Game[]>()
  const today = new Date().toDateString()
  const tomorrow = new Date(Date.now() + 24 * 3600_000).toDateString()
  for (const g of games) {
    const d = new Date(g.startsAt)
    const key = d.toDateString() === today ? 'Today' : d.toDateString() === tomorrow ? 'Tomorrow' : d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
    out.set(key, [...(out.get(key) ?? []), g])
  }
  return [...out]
}

export const sidesOf = (g: Game) => (homeFirst(g.league) ? ['home', 'away'] as const : ['away', 'home'] as const)
export const startTime = (g: Game) => new Date(g.startsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
export const startDay = (g: Game) => new Date(g.startsAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })

/** What the game's state says in a few characters. */
export function status(g: Game): string {
  if (g.status === 'live') return [g.score?.period, g.score?.clock].filter(Boolean).join(' ') || 'Live'
  if (g.status === 'final') return 'Final'
  const d = new Date(g.startsAt)
  return d.toDateString() === new Date().toDateString() ? startTime(g) : `${startDay(g)}, ${startTime(g)}`
}

export function profit(h: HomeData): { label: string; text: string; up: boolean } {
  if (h.e.pnlUsd === null) return { label: 'Worth now, on these games', text: usd(h.worth), up: false }
  return { label: 'Your profit on these games', text: usd(h.e.pnlUsd, { sign: true }), up: h.e.pnlUsd > 0.004 }
}

export const sourcesHeld = (h: HomeData) => VENUES.filter((v) => h.positions.some((p) => p.venue === v))
