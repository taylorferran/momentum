'use client'

import type { Game, UnifiedPosition } from '@/lib/model/types'
import { VENUES } from '@/lib/model/types'
import { exposure, worth } from '@/lib/model/exposure'
import { usd } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import { Stat } from './kit'
import { Home } from './screens/HomeScreen'
import { Pnl, Tick, VenueIcon } from './ui'

const RANK = { live: 0, scheduled: 1, final: 2 } as const
type Held = ReadonlyMap<string, UnifiedPosition[]>

/** Held games first, then live, soonest first. */
export function sortGames(games: Game[], held: Held): Game[] {
  return [...games].sort((a, b) =>
    Number(held.has(b.id)) - Number(held.has(a.id))
    || RANK[a.status] - RANK[b.status]
    || (a.status === 'final' ? Date.parse(b.startsAt) - Date.parse(a.startsAt) : Date.parse(a.startsAt) - Date.parse(b.startsAt))
    || a.id.localeCompare(b.id))
}

/** 0 is a coin flip. The win probability when there is one, otherwise the margin. */
export function closeness(g: Game): number {
  if (g.status !== 'live') return 2
  if (g.homeWin !== undefined) return Math.abs(g.homeWin - 0.5) * 2
  if (!g.score) return 1.5
  const scale = { nfl: 21, nba: 25, nhl: 4, epl: 3 }[g.league]
  return Math.min(1, Math.abs(g.score.home - g.score.away) / scale)
}

export function groupPositions(positions: Iterable<UnifiedPosition>, games: Record<string, Game>) {
  const held = new Map<string, UnifiedPosition[]>()
  const other: UnifiedPosition[] = []
  for (const p of positions) {
    if (p.gameId && games[p.gameId]) held.set(p.gameId, [...(held.get(p.gameId) ?? []), p])
    else other.push(p)
  }
  return { held, other }
}

/** The one game to put forward: yours, then one with words and soon, then whatever is on. */
export function pickGame(games: Game[], held: Held, now = Date.now()): Game | null {
  const open = games.filter((g) => g.status !== 'final')
  const words = (g: Game) => !!g.venues?.includes('mentioned') && Date.parse(g.startsAt) < now + 36 * 3600_000
  return [...open].sort((a, b) =>
    Number(held.has(b.id)) - Number(held.has(a.id))
    || Number(words(b)) - Number(words(a))
    || RANK[a.status] - RANK[b.status]
    || Date.parse(a.startsAt) - Date.parse(b.startsAt))[0] ?? null
}

/** The home page. */
export function Games() {
  const { state, link } = useLive()
  if (!state) return <Loading lost={link === 'lost'} />
  return <Home />
}

/** The wallet's whole day as one number, then the figures under it. */
export function Standing({ held, title = 'Your profit on these games' }: { held: Held; title?: string }) {
  const positions = [...held.values()].flat()
  const e = exposure(positions)
  const value = worth(positions)
  return (
    <section>
      <p className="text-[44px] font-normal leading-none tracking-tight tabular-nums md:text-[56px]">
        {e.pnlUsd === null ? <Tick k={Math.round(value * 100)}>{usd(value)}</Tick> : <Tick k={Math.round(e.pnlUsd * 100)}><Pnl value={e.pnlUsd} /></Tick>}
      </p>
      <h1 className="mt-2 text-[15px] text-muted">{e.pnlUsd === null ? 'Worth now, on these games' : title}</h1>
      <dl className="mt-8 grid grid-cols-2 gap-x-4 gap-y-6 md:grid-cols-4">
        <Stat label="Staked">{e.pnlUsd === null ? 'Not known' : usd(e.stakedUsd)}</Stat>
        <Stat label="Worth now">{usd(value)}</Stat>
        <Stat label="Bets" note={`on ${held.size} ${held.size === 1 ? 'game' : 'games'}`}>{positions.length}</Stat>
        <Stat label="Sources" className="md:text-right">
          <span className="flex gap-1 md:ml-auto">{VENUES.filter((v) => positions.some((p) => p.venue === v)).map((v) => <VenueIcon key={v} venue={v} size={28} label />)}</span>
        </Stat>
      </dl>
      {e.unknown > 0 && <p className="mt-3 text-[13px] text-muted">{e.unknown} position{e.unknown > 1 ? 's' : ''} {e.pnlUsd === null ? 'with no known cost, so no profit figure' : 'left out of the profit: cost or price unknown'}</p>}
    </section>
  )
}

export function GameClock({ game: g }: { game: Game }) {
  if (g.status === 'live') {
    return (
      <span className="flex items-center gap-1.5 text-ink">
        <span className="size-1.5 rounded-full bg-down animate-live" />
        {g.score?.period ? `${g.score.period} ${g.score.clock ?? ''}`.trim() : g.score?.clock ?? 'In progress'}
      </span>
    )
  }
  if (g.status === 'final') return <span className="text-muted">Final</span>
  return <span className="text-second" suppressHydrationWarning>{kickoff(g)}</span>
}

function kickoff(g: Game): string {
  const d = new Date(g.startsAt)
  const day = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return `${day}, ${g.startApprox ? 'about ' : ''}${time}`
}

export function Loading({ lost }: { lost: boolean }) {
  return (
    <div aria-busy="true">
      <p className="text-[15px] text-muted">{lost ? 'Can’t reach the server. Trying again.' : 'Loading games'}</p>
      <div className="mt-6 h-14 w-56 animate-pulse rounded-[14px] bg-black/[0.04]" />
      <div className="mt-6 h-80 animate-pulse rounded-[24px] bg-black/[0.04]" />
      <div className="mt-6 grid grid-cols-2 gap-4 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <div key={i} className="h-16 animate-pulse rounded-[14px] bg-black/[0.04]" />)}</div>
    </div>
  )
}
