'use client'

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import type { FeedEvent, Game, GameInfo, Market, UnifiedPosition, ViewState } from '@/lib/model/types'
import { exposure, worth, type Exposure } from '@/lib/model/exposure'
import { endsNow, need, type EndsNow, type Need, type Standing } from '@/lib/model/needs'
import { affects, holdings, type Holdings } from '@/lib/model/affects'
import { joinSeries, type Point } from '@/lib/model/series'
import { usd } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import { JupTradeSheet } from '../JupTrade'

export interface GameData {
  state: ViewState
  game: Game
  markets: Market[]
  positions: UnifiedPosition[]
  /** Newest first. */
  events: FeedEvent[]
  series: ReadonlyMap<string, Point[]>
  info: GameInfo | undefined
  e: Exposure
  worth: number
  ends: EndsNow | null
  needs: { p: UnifiedPosition; n: Need }[]
  held: Holdings
  mine: (e: FeedEvent) => boolean
  /** Seconds. The latest moment the data has reached (a replay runs in its own time). */
  now: number
  trade: (marketId: string, side: 'yes' | 'no') => void
}

const Ctx = createContext<GameData | null>(null)

export function useGame(): GameData {
  const v = useContext(Ctx)
  if (!v) throw new Error('useGame outside GameProvider')
  return v
}

const ORDER: Record<Standing, number> = { losing: 0, level: 1, winning: 2, unknown: 3, won: 4, lost: 5 }

/** Everything about one game, worked out once, plus the Polymarket trade sheet. */
export function GameProvider({ id, children }: { id: string; children: ReactNode }) {
  const { state } = useLive()
  const [trading, setTrading] = useState<{ marketId: string; side: 'yes' | 'no' } | null>(null)

  const data = useMemo((): GameData | null => {
    const game = state?.games[id]
    if (!state || !game) return null
    const of = <T extends { gameId: string | null }>(r: Record<string, T>) => Object.values(r).filter((x) => x.gameId === id)
    const markets = of(state.markets)
    const positions = of(state.positions)
    const series = joinSeries(of(state.series))
    const events = of(state.events).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))

    const e = exposure(positions)
    const held = holdings(positions)
    const needs = game.status === 'final' ? [] : positions.filter((p) => p.status === 'open')
      .map((p) => ({ p, n: need(p, state.markets[p.marketId], game) }))
      .sort((a, b) => ORDER[a.n.standing] - ORDER[b.n.standing])

    const start = Date.parse(game.startsAt) / 1000
    const mine = (x: FeedEvent) => affects(x, held)
    const latest = Math.max(
      ...[...series.values()].map((p) => p.at(-1)?.[0] ?? 0),
      ...events.slice(0, 1).map((x) => Date.parse(x.at) / 1000),
      game.status === 'scheduled' ? 0 : start,
    )

    return {
      state, game, markets, positions, events, series, info: state.info[id],
      e, worth: worth(positions), ends: game.status === 'live' ? endsNow(positions, state.markets, game) : null,
      needs, held, mine,
      now: state.meta.mode === 'live' ? Math.max(latest, Date.now() / 1000) : latest,
      trade: (marketId, side) => setTrading({ marketId, side }),
    }
  }, [state, id])

  if (!data) return null
  const tradeMarket = trading ? state!.markets[trading.marketId] : undefined
  return (
    <Ctx.Provider value={data}>
      {children}
      {trading && tradeMarket?.venue === 'polymarket' && <JupTradeSheet market={tradeMarket} initialSide={trading.side} onClose={() => setTrading(null)} />}
    </Ctx.Provider>
  )
}

/** Profit, or what it's worth when no cost is known. Never a guessed profit. */
export function headline(d: GameData): { label: string; text: string; up: boolean | null } {
  if (!d.e.count) return { label: 'No bets on this game yet', text: '-', up: null }
  if (d.e.pnlUsd === null) return { label: 'Worth now', text: usd(d.worth), up: null }
  return { label: 'Your profit on this game', text: usd(d.e.pnlUsd, { sign: true }), up: d.e.pnlUsd > 0.004 ? true : d.e.pnlUsd < -0.004 ? false : null }
}
