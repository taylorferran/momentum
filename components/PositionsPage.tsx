'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import type { UnifiedPosition, Venue } from '@/lib/model/types'
import { VENUE_LABEL, VENUES } from '@/lib/model/types'
import { exposure, worth } from '@/lib/model/exposure'
import { usd } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import { Chip, ChipRow, Panel, TeamBall } from './kit'
import { GameClock, groupPositions, Loading, sortGames, Standing } from './Games'
import { WalletPicker } from './Nav'
import { MissingSources, PositionRow } from './Positions'
import { Pnl, VenueIcon } from './ui'
import { useBalances, type MomentumPosition } from '@/lib/client/chain'
import type { Game } from '@/lib/model/types'

/** Every position this wallet holds, whichever game it's on. */
export function PositionsPage() {
  const { state, link, wallet } = useLive()
  // Momentum's own Perps positions, read from devnet for the connected wallet.
  const live = state?.meta.mode === 'live'
  const bal = useBalances(wallet?.account.address ?? null, live)
  const momentum = bal?.held ?? []
  const [only, setOnly] = useState<Venue | null>(null)
  const [adding, setAdding] = useState(false)
  const { held, other, all } = useMemo(() => {
    const all = Object.values(state?.positions ?? {})
    return { ...groupPositions(only ? all.filter((p) => p.venue === only) : all, state?.games ?? {}), all }
  }, [state?.positions, state?.games, only])

  if (!state) return <Loading lost={link === 'lost'} />
  if (!all.length && !momentum.length) {
    const none = state.meta.walletKind === 'none'
    const loading = state.meta.sources.some((s) => s.id.startsWith('pos-') && s.state === 'loading')
    return (
      <div className="pt-8">
        <h1 className="text-4xl font-medium tracking-tight md:text-6xl">My positions</h1>
        <p className="mt-2 max-w-lg text-[17px] text-muted">
          {none ? `Add a wallet to see everything it holds on ${state.meta.venues.filter((v) => v !== 'kalshi').map((v) => VENUE_LABEL[v]).join(' and ')}, grouped by game.` : loading ? 'Reading this wallet.' : 'This wallet has no positions on these leagues.'}
        </p>
        {none && <button onClick={() => setAdding(true)} className="pill-accent mt-6 h-12 rounded-[14px] px-7 text-[15px] font-medium">Add wallet</button>}
        <div className="mt-6"><MissingSources /></div>
        {adding && <WalletPicker onClose={() => setAdding(false)} />}
      </div>
    )
  }
  const games = sortGames([...held.keys()].map((id) => state.games[id]!), held)
  const venues = VENUES.filter((v) => all.some((p) => p.venue === v))
  return (
    <div>
      <Standing held={held} title={only ? `Your profit on ${VENUE_LABEL[only]}` : 'Your profit on these games'} />
      {worth(all) > 0 && venues.length > 1 && <Composition positions={all} venues={venues} />}
      <ChipRow label="Filter by source" className="mt-6">
        <Chip on={only === null} onClick={() => setOnly(null)}>All</Chip>
        {venues.map((v) => <Chip key={v} on={only === v} onClick={() => setOnly(v)}><VenueIcon venue={v} size={18} />{VENUE_LABEL[v]}</Chip>)}
      </ChipRow>
      <div className="mt-3"><MissingSources /></div>
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-2">
        {momentum.length > 0 && <MomentumPanel rows={momentum} games={state.games} />}
        {games.map((g) => {
          const mine = held.get(g.id)!
          return (
            <Panel key={g.id}>
              <Link href={`/game/${g.id}`} className="-m-2 flex items-center gap-3 rounded-[14px] p-2 hover:bg-tint/[0.04]">
                <span className="flex -space-x-2.5"><TeamBall team={g.away} size={38} lit /><TeamBall team={g.home} size={38} lit /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[17px] font-medium tracking-tight">{g.away.short} at {g.home.short}{g.score && g.status !== 'scheduled' ? <span className="ml-2 text-second tabular-nums">{g.score.away}-{g.score.home}</span> : null}</span>
                  <span className="block text-xs"><GameClock game={g} /></span>
                </span>
                <Pnl value={exposure(mine).pnlUsd} className="text-lg font-medium" />
              </Link>
              <ul className="mt-3 divide-y divide-line">{mine.map((p) => <li key={p.id}><PositionRow p={p} bare /></li>)}</ul>
            </Panel>
          )
        })}
        {other.length > 0 && (
          <Panel title="Not on a game here">
            <p className="-mt-2 mb-1 text-xs text-muted">Held by this wallet, but not matched to a game on this page.</p>
            <ul className="divide-y divide-line">{other.map((p) => <li key={p.id}><PositionRow p={p} /></li>)}</ul>
          </Panel>
        )}
      </div>
    </div>
  )
}

/** What the wallet's money is in, by source. */
const OUTCOME_SIDE = ['home', 'away', 'draw'] as const

/** Perps positions on Momentum's own markets (devnet, test dollars), each linking to its game's Perps page. */
function MomentumPanel({ rows, games }: { rows: MomentumPosition[]; games: Record<string, Game> }) {
  const total = rows.reduce((s, r) => s + (r.pnl ?? 0), 0)
  return (
    <Panel title="Momentum Perps (test dollars)">
      <p className="-mt-2 mb-1 flex items-baseline justify-between text-xs text-muted"><span>Your trading account on devnet, priced at each Feed.</span><Pnl value={total} className="text-base font-medium" /></p>
      <ul className="divide-y divide-line">
        {rows.map((r, i) => {
          const g = games[r.gameId]
          const side = OUTCOME_SIDE[r.outcome] ?? 'home'
          const what = side === 'draw' ? 'Draw' : g ? `${g[side].short} to win` : `${side} to win`
          return (
            <li key={`${r.gameId}${r.outcome}${i}`}>
              <Link href={`/game/${r.gameId}/perps`} className="flex items-center justify-between gap-3 py-3 hover:text-ink">
                <span className="min-w-0">
                  <span className="block truncate text-[15px] font-medium">{what} · <span className={r.contracts > 0 ? 'text-up' : 'text-down'}>{r.contracts > 0 ? 'Up' : 'Down'}</span>{r.locked ? <span className="ml-1 text-[12px] font-normal text-muted">Isolated</span> : null}</span>
                  <span className="block text-[13px] text-muted tabular-nums">{g ? `${g.away.short} at ${g.home.short} · ` : ''}{Math.abs(r.contracts).toLocaleString()} from {(r.entry * 100).toFixed(1)}¢{r.mark !== null ? ` · now ${(r.mark * 100).toFixed(1)}¢` : ''}</span>
                </span>
                {r.pnl === null ? <span className="text-muted">-</span> : <Pnl value={r.pnl} className="text-[15px] font-medium" />}
              </Link>
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}

function Composition({ positions, venues }: { positions: UnifiedPosition[]; venues: readonly Venue[] }) {
  const parts = venues.map((v) => ({ v, n: worth(positions.filter((p) => p.venue === v)) })).filter((p) => p.n > 0)
  const sum = parts.reduce((a, p) => a + p.n, 0)
  if (parts.length < 2 || sum <= 0) return null
  return (
    <ul className="mt-7 flex flex-wrap items-center gap-3" aria-label="Value by source">
      {parts.map(({ v, n }) => (
        <li key={v} className="puff flex items-center gap-3 rounded-full py-2 pl-2 pr-5">
          <VenueIcon venue={v} size={34} />
          <span><span className="block text-[15px] font-medium tabular-nums">{usd(n)}</span><span className="block text-xs text-muted tabular-nums">{VENUE_LABEL[v]}, {Math.round((n / sum) * 100)}%</span></span>
        </li>
      ))}
    </ul>
  )
}
