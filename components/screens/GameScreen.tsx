'use client'

import Link from 'next/link'
import clsx from 'clsx'
import { useMemo, useState, type ReactNode } from 'react'
import type { FeedEvent, UnifiedPosition, Venue } from '@/lib/model/types'
import { VENUE_LABEL } from '@/lib/model/types'
import { board, type Board, type BoardKind, type BoardRow, type Cell } from '@/lib/model/board'
import { markers } from '@/lib/model/markers'
import type { Point } from '@/lib/model/series'
import { cents, count, usd } from '@/lib/model/format'
import { LEAGUE_LABEL } from '@/lib/matching/teams'
import { useLive } from '@/lib/client/live'
import { Segmented, TeamBall, TextTabs } from '../kit'
import { Feed } from '../Feed'
import { Discover, Movers } from '../Discover'
import { InfoCard } from '../GameCards'
import { Transcript } from '../Words'
import { RecapButton } from '../Recap'
import { JupSellSheet } from '../JupTrade'
import { WalletPicker } from '../Nav'
import { Pnl, Side, SourceIcon, Tick, VenueIcon } from '../ui'
import { LineChart, type Pin } from './charts'
import { GameTabs, TradeTeaser } from '../trade/parts'
import { headline, odds, useGame, wordAria, wordStatus, type WordRow } from './data'
import { sidesOf, status } from './home'

/**
 * One game, in the order a fan asks: what's the score, what does each venue
 * charge for each result, and how are my bets doing. Everything else (plays,
 * every other market, injuries) sits in tabs under the prices.
 */
export function GameScreen({ notice }: { notice?: ReactNode }) {
  return (
    <div className="grid items-start gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      <div className="min-w-0 lg:col-start-1 lg:row-start-1">
        <Header />
        <Prices />
      </div>
      <aside className="space-y-4 lg:sticky lg:top-24 lg:col-start-2 lg:row-span-2 lg:row-start-1">
        <YourBets notice={notice} />
        <TradeTeaser />
        <Latest />
      </aside>
      <div className="min-w-0 lg:col-start-1 lg:row-start-2"><Sections /></div>
    </div>
  )
}

/** The venues this page shows prices from (Mentioned's words are not game prices). */
function useVenues(): Venue[] {
  const { state } = useGame()
  return state.meta.venues.filter((v) => v !== 'mentioned')
}

/** Every venue with this game, with a link to its own page where one is known. */
function venueLinks(d: ReturnType<typeof useGame>, venues: Venue[]): { v: Venue; url: string | null }[] {
  return venues.filter((v) => d.game.venues?.includes(v) || d.markets.some((m) => m.venue === v))
    .map((v) => ({ v, url: d.markets.find((x) => x.venue === v && x.url && !x.byTeam)?.url ?? null }))
}

function Header() {
  const d = useGame()
  const venues = useVenues()
  const g = d.game
  const [a, b] = sidesOf(g)
  const scored = g.score && g.status !== 'scheduled'
  return (
    <header>
      <Link href="/" className="mb-3 inline-flex h-9 items-center gap-1 text-[15px] text-muted hover:text-ink">
        <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="m15 6-6 6 6 6" /></svg>
        All games
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex shrink-0 -space-x-3"><TeamBall team={g[a]} size={48} /><TeamBall team={g[b]} size={48} /></span>
          <div className="min-w-0">
            <h1 className="truncate text-[22px] font-medium tracking-tight tabular-nums md:text-[28px]">
              {g[a].short} {scored ? <span>{g.score![a]}<span className="px-1.5 text-dim">-</span>{g.score![b]}</span> : <span className="text-muted">{g.league === 'epl' ? 'v' : 'at'}</span>} {g[b].short}
            </h1>
            <p className="flex items-center gap-1.5 text-[15px] text-muted" suppressHydrationWarning>
              {g.status === 'live' && <span className="size-1.5 rounded-full bg-down animate-live" />}
              {LEAGUE_LABEL[g.league]} · {status(g)}{g.tv?.[0] ? ` · ${g.tv[0]}` : ''}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {venueLinks(d, venues).map(({ v, url }) => url ? (
            <a key={v} href={url} target="_blank" rel="noopener noreferrer" aria-label={`${VENUE_LABEL[v]}, opens in a new tab`}
              className="pill flex h-9 items-center gap-1.5 rounded-[10px] px-2.5 text-[14px] font-medium">
              <VenueIcon venue={v} size={18} />{VENUE_LABEL[v]}
            </a>
          ) : (
            <span key={v} className="flex h-9 items-center gap-1.5 px-1.5 text-[14px] text-muted"><VenueIcon venue={v} size={18} />{VENUE_LABEL[v]}</span>
          ))}
          <RecapButton game={g} positions={d.positions} />
        </div>
      </div>
      <WinChance />
      <GameTabs className="mt-5" />
    </header>
  )
}

/** The scoreboard's own chance, as one thin bar. */
function WinChance() {
  const { game: g } = useGame()
  if (g.status !== 'live' || g.homeWin === undefined) return null
  const [l, r] = sidesOf(g)
  const p = l === 'home' ? g.homeWin : 1 - g.homeWin
  return (
    <div className="mt-4 max-w-md">
      <div className="flex h-1.5 overflow-hidden rounded-full bg-[#ececef]" aria-hidden><span className="h-full bg-accent transition-[width] duration-500" style={{ width: `${Math.round(p * 100)}%` }} /></div>
      <p className="mt-1.5 flex justify-between text-[13px] text-muted tabular-nums">
        <span>{g[l].short} {Math.round(p * 100)}%</span><span className="text-dim">Win chance, ESPN</span><span>{100 - Math.round(p * 100)}% {g[r].short}</span>
      </p>
    </div>
  )
}

const KIND_LABEL: Record<BoardKind, string> = { winner: 'Result', spread: 'Spread', total: 'Total' }
const FIRST_ROWS = 5
/** Whose line is drawn when a row has more than one. */
const LINE_ORDER: Venue[] = ['polymarket', 'kalshi', 'world']

/** The line for one row: the first venue with a price history, read as this row's side. */
function lineOf(row: BoardRow, series: ReadonlyMap<string, Point[]>): { venue: Venue; pts: Point[] } | null {
  for (const v of LINE_ORDER) {
    const c = row.cells[v]
    const pts = c && series.get(c.market.id)
    if (c && pts && pts.length >= 2) return { venue: v, pts: c.side === 'yes' ? pts : pts.map(([t, p]): Point => [t, 1 - p]) }
  }
  return null
}

/**
 * The page's main block: each result (or line) down the side, each venue
 * across the top, its price in each cell, the cheapest marked. A Polymarket
 * price buys here; World's and Kalshi's open their own sites.
 */
function Prices() {
  const d = useGame()
  const venues = useVenues()
  const boards = useMemo(() => (['winner', 'spread', 'total'] as const)
    .map((k) => board(d.game, d.markets, k, venues)).filter((b) => b.rows.length > 0), [d.game, d.markets, venues])
  const [kind, setKind] = useState<BoardKind>('winner')
  const b = boards.find((x) => x.kind === kind) ?? boards[0]
  if (!b) {
    return (
      <section className="flat mt-6 rounded-[20px] px-5 py-8" aria-label="Prices">
        <h2 className="text-[17px] font-medium">No prices on this game yet</h2>
        <p className="mt-1 text-[15px] text-muted">{d.state.meta.sources.some((s) => s.state === 'loading') ? 'Still reading the venues.' : 'None of the venues has an open market on it right now.'}</p>
      </section>
    )
  }
  return (
    <section className="mt-6" aria-label="Prices">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[22px] font-medium tracking-tight md:text-[24px]">Prices</h2>
        {boards.length > 1 && (
          <Segmented label="Bet type" value={b.kind} onChange={setKind} options={boards.map((x) => [x.kind, KIND_LABEL[x.kind]] as const)} />
        )}
      </div>
      <PriceTable key={b.kind} b={b} />
    </section>
  )
}

function PriceTable({ b }: { b: Board }) {
  const d = useGame()
  const [all, setAll] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  const rows = all ? b.rows : b.rows.slice(0, FIRST_ROWS)
  const row = b.rows.find((r) => r.key === picked) ?? b.rows.find((r) => lineOf(r, d.series)) ?? b.rows[0]!
  const cols = { gridTemplateColumns: `minmax(0,1fr) repeat(${b.venues.length}, minmax(64px, 96px))` }
  return (
    <>
      <div className="flat mt-3 overflow-hidden rounded-[20px]" role="table" aria-label={`${KIND_LABEL[b.kind]} prices by venue`}>
        <div role="row" className="grid items-center gap-1 border-b border-line px-3 py-2.5 md:px-4" style={cols}>
          <span role="columnheader" className="text-[13px] text-muted">{b.kind === 'winner' ? 'Who wins' : b.kind === 'spread' ? 'Line' : 'Points'}</span>
          {b.venues.map((v) => (
            <span key={v} role="columnheader" className="flex items-center justify-center gap-1.5 text-[13px] font-medium text-second">
              <VenueIcon venue={v} size={18} /><span className="hidden sm:inline">{VENUE_LABEL[v]}</span><span className="sr-only sm:hidden">{VENUE_LABEL[v]}</span>
            </span>
          ))}
        </div>
        {rows.map((r) => (
          <div key={r.key} role="row" style={cols}
            className={clsx('grid items-center gap-1 border-b border-line px-3 py-1.5 last:border-b-0 md:px-4', r.key === row.key && 'bg-[#fafafb]')}>
            <button role="rowheader" onClick={() => setPicked(r.key)} aria-pressed={r.key === row.key}
              className="flex min-h-11 min-w-0 items-center gap-2.5 text-left">
              {r.team ? <TeamBall team={d.game[r.team]} size={28} /> : <span aria-hidden className="size-7 shrink-0 rounded-full bg-[#ececef]" />}
              <span className="truncate text-[15px] font-medium">{r.label}</span>
            </button>
            {b.venues.map((v) => <PriceCell key={v} row={r} venue={v} cell={r.cells[v]} />)}
          </div>
        ))}
        {b.rows.length > FIRST_ROWS && (
          <button onClick={() => setAll(!all)} className="h-11 w-full border-t border-line text-[14px] text-muted hover:text-ink">
            {all ? 'Show fewer' : `Show ${b.rows.length - FIRST_ROWS} more lines`}
          </button>
        )}
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-muted">
        Price of a $1 payout. <span className="font-medium text-accent">Blue</span> is the cheapest venue.
        {b.venues.includes('polymarket') && d.state.meta.mode === 'live' && ' Tap a Polymarket price to buy it here through Jupiter; the others open the venue.'}
        {b.venues.includes('world') && ' World shows its last trade.'}
      </p>
      <RowChart row={row} />
    </>
  )
}

function PriceCell({ row, venue, cell }: { row: BoardRow; venue: Venue; cell: Cell | undefined }) {
  const d = useGame()
  if (!cell) return <span className="text-center text-[15px] text-dim" aria-label={`${VENUE_LABEL[venue]}: no price`}>-</span>
  const best = row.best === venue
  const price = cents(cell.price)
  const style = clsx('mx-auto flex h-10 w-full max-w-[84px] items-center justify-center rounded-[10px] text-[15px] tabular-nums transition-colors',
    best ? 'bg-accent/[0.08] font-semibold text-accent hover:bg-accent/[0.14]' : 'font-medium hover:bg-black/[0.04]')
  const body = <Tick k={price}>{price}</Tick>
  const what = `${row.label} on ${VENUE_LABEL[venue]}, ${price}${best ? ', cheapest' : ''}`
  if (venue === 'polymarket' && d.state.meta.mode === 'live' && cell.market.status === 'open') {
    return <button onClick={() => d.trade(cell.market.id, cell.side)} aria-label={`Buy ${what}`} className={style}>{body}</button>
  }
  if (!cell.market.url) return <span className={style} aria-label={what}>{body}</span>
  return <a href={cell.market.url} target="_blank" rel="noopener noreferrer" aria-label={`${what}, opens ${VENUE_LABEL[venue]}`} className={style}>{body}</a>
}

/** The picked row's price over time, with the plays that came as it moved. */
function RowChart({ row }: { row: BoardRow }) {
  const d = useGame()
  const line = useMemo(() => {
    const l = lineOf(row, d.series)
    if (!l) return null
    // Once it has started, the game is what matters: from a little before kickoff.
    const start = Date.parse(d.game.startsAt) / 1000 - 20 * 60
    const i = d.game.status === 'scheduled' ? -1 : l.pts.findIndex((p) => p[0] >= start)
    return { ...l, pts: i > 0 ? l.pts.slice(i - 1) : l.pts }
  }, [row, d.series, d.game])
  const pins: Pin[] = useMemo(() => !line ? [] : markers(d.events, line.pts, 6, 0.03)
    .map((m) => ({ t: Date.parse(m.event.at) / 1000, event: m.event, up: m.to >= m.from })), [line, d.events])
  if (!line) return null
  return (
    <div className="mt-5">
      <p className="mb-2 flex items-center gap-1.5 text-[13px] text-muted"><VenueIcon venue={line.venue} size={16} />{row.label}, {VENUE_LABEL[line.venue]} price</p>
      <LineChart pts={line.pts} fmt={(v) => cents(v)} pins={pins} label={`${row.label} price on ${VENUE_LABEL[line.venue]}`} className="h-[200px] md:h-[260px]" />
    </div>
  )
}

const LIGHT = { winning: 'bg-up', won: 'bg-up', losing: 'bg-down', lost: 'bg-[#c9c9d0]', level: 'bg-dim', unknown: 'bg-[#d8d8df]' } as const

/** The card on the right: how you're doing on this game, and each bet. */
function YourBets({ notice }: { notice?: ReactNode }) {
  const d = useGame()
  const [adding, setAdding] = useState(false)
  const h = headline(d)
  const none = d.state.meta.walletKind === 'none'
  if (!d.positions.length) {
    return (
      <section className="puff rounded-[20px] p-5" aria-label="Your bets">
        <h2 className="text-[17px] font-medium">Your bets</h2>
        <p className="mt-1 text-[15px] text-muted">
          {none ? 'Add a wallet to see what you hold on this game, from every venue.' : 'Nothing on this game yet.'}
        </p>
        {none && <button onClick={() => setAdding(true)} className="pill-accent mt-4 h-11 w-full rounded-[14px] text-[15px] font-medium">Add wallet</button>}
        {notice}
        {adding && <WalletPicker paste onClose={() => setAdding(false)} />}
      </section>
    )
  }
  const need = new Map(d.needs.map((x) => [x.p.id, x.n]))
  const list = [...d.positions].sort((a, b) => Number(a.status !== 'open' && a.status !== 'locked') - Number(b.status !== 'open' && b.status !== 'locked'))
  return (
    <section className="puff rounded-[20px] p-5" aria-label="Your bets">
      <p className="text-[13px] text-muted">{h.label}</p>
      <p className={clsx('mt-1 text-[36px] font-normal leading-none tracking-tight tabular-nums', h.up === true ? 'text-up' : h.up === false ? 'text-down' : 'text-ink')}>
        <Tick k={h.text}>{h.text}</Tick>
      </p>
      <p className="mt-2 text-[13px] text-muted tabular-nums">
        {d.e.pnlUsd !== null && <>Staked {usd(d.e.stakedUsd)} · </>}Worth {usd(d.worth)}
        {d.ends && d.ends.decided > 0 && <> · If it ended now <span className="text-ink">{usd(d.ends.pnlUsd, { sign: true })}</span></>}
      </p>
      <ul className="mt-4 divide-y divide-line border-t border-line">
        {list.map((p) => <li key={p.id}><BetRow p={p} need={need.get(p.id)} /></li>)}
      </ul>
      {notice}
    </section>
  )
}

/** One bet, small: what, how it stands, what it's worth. Sold here when it's a Polymarket bet you hold. */
function BetRow({ p, need }: { p: UnifiedPosition; need?: { standing: keyof typeof LIGHT; text: string } }) {
  const { state, wallet } = useLive()
  const [selling, setSelling] = useState(false)
  const sellable = p.venue === 'polymarket' && p.status === 'open' && state?.meta.mode === 'live'
    && !!wallet && wallet.account.address === state.meta.wallet
  const done = p.status === 'settled' ? (p.valueUsd === 0 ? 'Lost' : 'Settled') : p.status === 'claimable' ? 'Won' : null
  return (
    <div className="flex items-center gap-3 py-3">
      <VenueIcon venue={p.venue} size={22} label />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-medium">{p.marketTitle} {p.product === 'most' || p.product === 'free-most' ? null : <Side side={p.side} />}</p>
        <p className="flex items-center gap-1.5 truncate text-[12px] text-muted tabular-nums">
          {need && <span className={clsx('size-1.5 shrink-0 rounded-full', LIGHT[need.standing])} aria-label={need.standing} />}
          {done ?? need?.text ?? `${count(p.contracts)}${p.avgPriceUsd === null ? '' : ` at ${cents(p.avgPriceUsd)}`}`}
        </p>
      </div>
      <div className="shrink-0 text-right">
        <p className="text-[15px] font-medium tabular-nums"><Tick k={p.valueUsd === null ? null : Math.round(p.valueUsd * 100)}>{usd(p.valueUsd)}</Tick></p>
        <p className="text-[12px]">{p.pnlUsd === null ? <span className="text-muted">{p.costUsd === null ? 'Cost unknown' : 'No price'}</span> : <Pnl value={p.pnlUsd} />}</p>
      </div>
      {sellable ? (
        <button onClick={() => setSelling(true)} aria-label={`Sell ${p.marketTitle}`} className="pill h-9 shrink-0 rounded-[10px] px-3 text-[13px] font-medium text-second">Sell</button>
      ) : p.url ? (
        <a href={p.url} target="_blank" rel="noopener noreferrer" aria-label={`${p.status === 'claimable' ? 'Collect' : 'Open'} ${p.marketTitle} on ${VENUE_LABEL[p.venue]}`}
          className={clsx('flex size-9 shrink-0 items-center justify-center rounded-[10px]', p.status === 'claimable' ? 'pill-accent' : 'pill text-muted')}>
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden><path d="M7 17 17 7M9 7h8v8" /></svg>
        </a>
      ) : null}
      {selling && <JupSellSheet position={p} onClose={() => setSelling(false)} />}
    </div>
  )
}

const PLAY_KINDS = new Set<FeedEvent['kind']>(['score', 'play', 'status', 'move', 'word'])

/** The last few things that happened, on a wide screen beside the prices. The Plays tab has them all. */
function Latest() {
  const d = useGame()
  const list = d.events.filter((e) => PLAY_KINDS.has(e.kind)).slice(0, 5)
  if (!list.length) return null
  return (
    <section className="flat hidden rounded-[20px] p-5 lg:block" aria-label="Latest">
      <h2 className="text-[17px] font-medium">Latest</h2>
      <ol className="mt-2 space-y-3">
        {list.map((e) => (
          <li key={e.id} className="flex gap-3 animate-line-in">
            <SourceIcon source={e.source} kind={e.kind} size={24} />
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-medium leading-snug">{e.title}</span>
              <span className="block text-[12px] text-muted tabular-nums" suppressHydrationWarning>
                {[e.clock, e.kind === 'move' && e.from !== undefined && e.to !== undefined ? `${cents(e.from)} to ${cents(e.to)}` : null].filter(Boolean).join(', ') || new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}

type Tab = 'words' | 'plays' | 'markets' | 'info'
const TAB_LABEL: Record<Tab, string> = { words: 'Words', plays: 'Plays', markets: 'All markets', info: 'Info' }

function Sections() {
  const d = useGame()
  const tabs = (['words', 'plays', 'markets', 'info'] as const).filter((t) => t !== 'words' || d.words.length > 0)
  const [tab, setTab] = useState<Tab>(d.words.length ? 'words' : 'plays')
  const on = tabs.includes(tab) ? tab : tabs[0]!
  return (
    <section className="mt-4 lg:mt-6" aria-label="More on this game">
      <TextTabs label="Sections" value={on} onChange={setTab} options={tabs.map((t) => [t, TAB_LABEL[t], t === 'words' ? d.words.length : undefined] as const)} />
      <div role="tabpanel" className="mt-4 space-y-4">
        {on === 'words' && <>
          <Words />
          <Transcript lines={d.lines} words={d.words.map((w) => w.w?.label ?? w.name)} />
        </>}
        {on === 'plays' && <div className="flat rounded-[20px] px-4 py-3 md:px-5"><Feed events={d.events} positions={d.positions} /></div>}
        {on === 'markets' && <>
          <Movers game={d.game} markets={d.markets} lines={d.series} />
          <Discover game={d.game} markets={d.markets} positions={d.positions} onTrade={d.trade} />
        </>}
        {on === 'info' && (d.info
          ? <InfoCard game={d.game} info={d.info} />
          : <p className="flat rounded-[20px] px-5 py-8 text-[15px] text-muted">Nothing more on this game yet.</p>)}
      </div>
    </section>
  )
}

/** Mentioned's words, when they're switched on: one line each, tap for the whole word. */
function Words() {
  const d = useGame()
  return (
    <ul className="flat overflow-hidden rounded-[20px] py-1.5">
      {d.words.map((r) => (
        <li key={r.m.id}>
          <button onClick={() => d.openWord(r.m.id)} aria-label={wordAria(r)}
            className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[#fafafb] md:px-5">
            <Dot r={r} />
            <span className="min-w-0 flex-1">
              <span className={clsx('flex items-baseline gap-2 text-[15px] font-medium', r.missed && 'text-muted line-through')}>
                <span className="truncate">{r.name}</span>
                {r.held.map((s) => <span key={s} className="shrink-0 text-[12px] no-underline"><Side side={s} /></span>)}
              </span>
              <span className="block truncate text-[12px] text-muted">{wordStatus(r)}</span>
            </span>
            <span className={clsx('w-14 shrink-0 text-right text-[13px] tabular-nums', r.said ? 'font-medium text-up' : 'text-muted')}>{r.said ? 'Said' : r.missed ? 'No' : odds(r)}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

function Dot({ r }: { r: WordRow }) {
  return (
    <span aria-hidden className={clsx('flex size-7 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold',
      r.said ? 'bg-up text-white' : r.missed ? 'bg-[#ececef] text-dim' : r.held.length ? 'bg-accent text-white' : 'bg-[#ececef] text-second')}>
      {r.said ? '✓' : r.name[0]?.toUpperCase()}
    </span>
  )
}
