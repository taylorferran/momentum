'use client'

import clsx from 'clsx'
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import type { ChatMessage, FeedEvent, Game, GameInfo, Market, TranscriptLine, UnifiedPosition, ViewState, WordIntel, WordState } from '@/lib/model/types'
import { exposure, worth, type Exposure } from '@/lib/model/exposure'
import { endsNow, need, type EndsNow, type Need, type Standing } from '@/lib/model/needs'
import { affects, holdings, type Holdings } from '@/lib/model/affects'
import { joinSeries, type Point } from '@/lib/model/series'
import { cents, displayWord, usd } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import { TradeSheet } from '../TradeSheet'
import { JupTradeSheet } from '../JupTrade'
import { Intel, Highlight } from '../Words'
import { OutLink, Side, Sheet } from '../ui'
import { Sparkline } from './charts'

export const SAID = new Set<WordState['status']>(['heard', 'locked', 'said'])

/** One Mentioned word, with everything any look needs to draw it. */
export interface WordRow {
  m: Market
  w: WordState | undefined
  name: string
  /** Most-said market: the price is a share of picks, not a chance. */
  most: boolean
  said: boolean
  missed: boolean
  p: number
  held: ('yes' | 'no')[]
  /** Paid Yes/No word still open: trades here. Anything else links out. */
  tradable: boolean
  intel: WordIntel | undefined
  pts: Point[] | undefined
}

export interface GameData {
  state: ViewState
  game: Game
  markets: Market[]
  positions: UnifiedPosition[]
  words: WordRow[]
  /** Newest first. */
  lines: TranscriptLine[]
  /** Newest first. */
  events: FeedEvent[]
  series: ReadonlyMap<string, Point[]>
  chat: ChatMessage[]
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
  openWord: (marketId: string) => void
}

const Ctx = createContext<GameData | null>(null)

export function useGame(): GameData {
  const v = useContext(Ctx)
  if (!v) throw new Error('useGame outside GameProvider')
  return v
}

const ORDER: Record<Standing, number> = { losing: 0, level: 1, winning: 2, unknown: 3, won: 4, lost: 5 }

/** Everything about one game, worked out once, plus the trade and word sheets. */
export function GameProvider({ id, children }: { id: string; children: ReactNode }) {
  const { state } = useLive()
  const [trading, setTrading] = useState<{ marketId: string; side: 'yes' | 'no' } | null>(null)
  const [word, setWord] = useState<string | null>(null)

  const data = useMemo((): GameData | null => {
    const game = state?.games[id]
    if (!state || !game) return null
    const of = <T extends { gameId: string | null }>(r: Record<string, T>) => Object.values(r).filter((x) => x.gameId === id)
    const markets = of(state.markets)
    const positions = of(state.positions)
    const series = joinSeries(of(state.series))
    const events = of(state.events).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
    const lines = of(state.lines).sort((a, b) => b.seq - a.seq)
    const sides = new Map<string, ('yes' | 'no')[]>()
    for (const p of positions) sides.set(p.marketId, [...(sides.get(p.marketId) ?? []), p.side])

    const words: WordRow[] = markets.filter((m) => m.venue === 'mentioned' && m.kind === 'word').map((m) => {
      const w = state.words[m.id]
      const most = m.product === 'most' || m.product === 'free-most'
      const yesno = m.product === 'yesno' || m.product === undefined
      return {
        m, w, most, name: displayWord(m.title),
        said: w ? SAID.has(w.status) : m.outcome === true,
        missed: w ? w.status === 'not_said' : m.outcome === false,
        p: m.yesPrice ?? 0,
        held: sides.get(m.id) ?? [],
        tradable: yesno && m.status === 'open' && !!m.amm,
        intel: state.intel[m.id],
        pts: series.get(m.id),
      }
    }).sort((a, b) => Number(a.most) - Number(b.most) || Number(b.held.length > 0) - Number(a.held.length > 0)
      || Number(b.said) - Number(a.said) || b.p - a.p || a.name.localeCompare(b.name))

    const e = exposure(positions)
    const held = holdings(positions)
    const needs = game.status === 'final' ? [] : positions.filter((p) => p.status === 'open' || p.status === 'locked')
      .map((p) => ({ p, n: need(p, state.markets[p.marketId], state.words[p.marketId], game) }))
      .sort((a, b) => ORDER[a.n.standing] - ORDER[b.n.standing])

    const start = Date.parse(game.startsAt) / 1000
    const mine = (x: FeedEvent) => affects(x, held)
    const latest = Math.max(
      ...[...series.values()].map((p) => p.at(-1)?.[0] ?? 0),
      ...events.slice(0, 1).map((x) => Date.parse(x.at) / 1000),
      game.status === 'scheduled' ? 0 : start,
    )

    return {
      state, game, markets, positions, words, lines, events, series, info: state.info[id], chat: of(state.chat),
      e, worth: worth(positions), ends: game.status === 'live' ? endsNow(positions, state.markets, state.words, game) : null,
      needs, held, mine,
      now: state.meta.mode === 'live' ? Math.max(latest, Date.now() / 1000) : latest,
      trade: (marketId, side) => { setWord(null); setTrading({ marketId, side }) },
      openWord: setWord,
    }
  }, [state, id])

  if (!data) return null
  const tradeMarket = trading ? state!.markets[trading.marketId] : undefined
  const row = data.words.find((w) => w.m.id === word)
  return (
    <Ctx.Provider value={data}>
      {children}
      {row && <WordSheet row={row} onClose={() => setWord(null)} />}
      {trading && tradeMarket && (tradeMarket.venue === 'polymarket'
        ? <JupTradeSheet market={tradeMarket} initialSide={trading.side} onClose={() => setTrading(null)} />
        : <TradeSheet market={tradeMarket} initialSide={trading.side} onClose={() => setTrading(null)} />)}
    </Ctx.Provider>
  )
}

/** How likely, in the market's own terms. */
export const odds = (r: WordRow) => (r.most ? `${Math.round(r.p * 100)}%` : cents(r.m.yesPrice))

/** The same words a screen reader hears in every look. */
export function wordAria(r: WordRow): string {
  const state = r.said ? 'said' : r.missed ? 'not said' : r.most ? `${Math.round(r.p * 100)}% of picks` : `${cents(r.m.yesPrice)} chance`
  return `${r.name}, ${state}${r.held.length ? `, you hold ${r.held.join(' and ')}` : ''}`
}

export function wordStatus(r: WordRow): string {
  if (r.said) return r.w?.clock ? `Said, ${r.w.clock}` : 'Said'
  if (r.missed) return 'Not said'
  if (r.w && r.w.threshold > 1) return `Said ${r.w.count} of ${r.w.threshold} times`
  if (r.most) return 'Share of all picks'
  return r.m.status === 'open' ? 'Not said yet' : 'Trading closed'
}

/** Tap any word: what it is, why, and Yes or No. */
function WordSheet({ row: r, onClose }: { row: WordRow; onClose: () => void }) {
  return <Sheet label={r.name} onClose={onClose}><WordBody row={r} /></Sheet>
}

/** One word in full: its state, the quote that settled it, and how to play it. */
export function WordBody({ row: r, trade: inline }: { row: WordRow; trade?: boolean }) {
  const { trade } = useGame()
  return (
    <div>
      <WordHead row={r} />
      {r.said && r.w?.snippet && <p className="well mt-4 rounded-[16px] p-4 text-[15px] leading-relaxed text-second">“<Highlight text={r.w.snippet} words={[r.w.label]} />”</p>}
      {r.tradable && !inline ? (
        <div className="mt-5 grid grid-cols-2 gap-2">
          {(['yes', 'no'] as const).map((s) => (
            <button key={s} onClick={() => trade(r.m.id, s)} aria-label={`Buy ${s === 'yes' ? 'Yes' : 'No'} on ${r.name}`}
              className={clsx('h-12 rounded-[14px] text-[16px] font-medium tabular-nums', s === 'yes' ? 'pill-yes' : 'pill-no')}>
              {s === 'yes' ? 'Yes' : 'No'} {cents(s === 'yes' ? r.m.yesPrice : r.m.noPrice)}
            </button>
          ))}
        </div>
      ) : r.tradable ? null : r.m.status !== 'resolved' && (r.m.product === 'yesno' || r.m.product === undefined)
        ? <p className="mt-4 text-[15px] text-muted">{r.m.status === 'locked' ? 'Already said, so trading is closed.' : 'Trading closes at the start of the game.'}</p>
        : <div className="mt-5"><OutLink url={r.m.url} label={r.m.status === 'open' ? (r.most ? 'Pick it on Mentioned' : 'Play it on Mentioned') : 'Open on Mentioned'} wide /></div>}
      {r.intel && <Intel i={r.intel} />}
    </div>
  )
}

export function WordHead({ row: r }: { row: WordRow }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[13px] text-muted">{r.most ? 'Most said' : 'Will they say it?'}</p>
        <h2 className={clsx('mt-0.5 truncate text-[28px] font-medium tracking-tight', r.missed && 'text-muted line-through')}>{r.name}</h2>
        <p className="mt-0.5 text-[13px] text-muted">{wordStatus(r)}{r.held.length > 0 && <> · You hold {r.held.map((s, i) => <span key={s}>{i > 0 && ' and '}<Side side={s} /></span>)}</>}</p>
      </div>
      <div className="shrink-0 text-right">
        {r.said ? <span className="inline-block rounded-full bg-up/10 px-3 py-1 text-[13px] font-medium text-up">Said</span>
          : <p className="text-[28px] font-medium tracking-tight tabular-nums">{odds(r)}</p>}
        {r.pts && !r.said && <Sparkline pts={r.pts} className="ml-auto mt-1" />}
      </div>
    </div>
  )
}

/** Profit, or what it's worth when no cost is known. Never a guessed profit. */
export function headline(d: GameData): { label: string; text: string; up: boolean | null } {
  if (!d.e.count) return { label: 'No bets on this game yet', text: '-', up: null }
  if (d.e.pnlUsd === null) return { label: 'Worth now', text: usd(d.worth), up: null }
  return { label: 'Your profit on this game', text: usd(d.e.pnlUsd, { sign: true }), up: d.e.pnlUsd > 0.004 ? true : d.e.pnlUsd < -0.004 ? false : null }
}
