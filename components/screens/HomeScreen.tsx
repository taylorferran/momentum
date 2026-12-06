'use client'

import Link from 'next/link'
import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import type { Game, Odds, Venue } from '@/lib/model/types'
import { VENUE_LABEL } from '@/lib/model/types'
import { exposure } from '@/lib/model/exposure'
import { cents } from '@/lib/model/format'
import { indexPrice, oddsOf, type Result } from '@/lib/model/odds'
import { LEAGUE_LABEL } from '@/lib/matching/teams'
import { useLive } from '@/lib/client/live'
import { shareOf } from '@/lib/sim/feed'
import { Segmented, TeamBall, TextTabs } from '../kit'
import { Pnl, Tick, VenueIcon } from '../ui'
import { Loading } from '../Games'
import { byDay, PITCH, profit, sidesOf, status, useHome, type HomeData } from './home'

/**
 * The front page sells Swing and Perps: the pitch with the market to trade now
 * beside it, every game as a market with its index and a way into each, then
 * the three ways to trade a game (Lock profit carries the wallet's own bets).
 */
export function Home() {
  const h = useHome()
  const ready = useSettled(h.market !== null || !h.slateLoading)
  if (!ready) return <Loading lost={false} />
  return (
    <div className="animate-fade-in space-y-14 md:space-y-20">
      <Hero h={h} />
      <Markets h={h} />
      <Products h={h} />
      {h.sheet}
    </div>
  )
}

/**
 * True once the page has what its first screen needs (a market to put
 * forward, or the slate has finished arriving with none), so the headline and
 * the market strip appear together instead of the strip popping in after.
 * Gives up waiting after four seconds, and never goes back to false.
 */
function useSettled(has: boolean): boolean {
  const [ok, setOk] = useState(has)
  useEffect(() => { if (has) setOk(true) }, [has])
  useEffect(() => {
    if (ok) return
    const t = setTimeout(() => setOk(true), 4000)
    return () => clearTimeout(t)
  }, [ok])
  return ok || has
}

/** Venues with game prices (Mentioned's words aren't), in display order. */
function usePriced(): Venue[] {
  const { state } = useLive()
  return (state?.meta.venues ?? []).filter((v) => v !== 'mentioned')
}

function useOdds(g: Game): Partial<Record<Venue, Odds>> {
  const { state } = useLive()
  const venues = usePriced()
  return useMemo(() => oddsOf(g, Object.values(state?.markets ?? {}), venues), [g, state?.markets, venues])
}

/** The results in the order the league reads them: away at home, or home v away with the draw between. */
const resultsOf = (g: Game): Result[] => (g.league === 'epl' ? ['home', 'draw', 'away'] : ['away', 'home'])
const resultCode = (g: Game, r: Result) => (r === 'draw' ? 'Draw' : g[r].code.toUpperCase())

const perps = (g: Game) => `/game/${g.id}/perps`
const swing = (g: Game) => `/game/${g.id}/swing`

/** Seconds left in the current clock-aligned window, ticking. */
function useWindowLeft(windowS = 300): number {
  const [now, setNow] = useState<number | null>(null)
  useEffect(() => {
    const read = () => setNow(Date.now() / 1000)
    read()
    const t = setInterval(read, 1000)
    return () => clearInterval(t)
  }, [])
  return now === null ? windowS : windowS - (now % windowS)
}
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

/** The top of the page: the headline across the full width, the punch line centred under it, then the market to trade now. */
function Hero({ h }: { h: HomeData }) {
  const venues = usePriced()
  const g = h.market
  return (
    <section className="pt-2 md:pt-4">
      <p className="flex flex-wrap items-center justify-center gap-2 text-[14px] text-muted">
        <span className="font-semibold text-ink">{PITCH.kind}</span>
        <span aria-hidden className="text-faint">·</span>
        <span className="flex -space-x-1">{venues.map((v) => <VenueIcon key={v} venue={v} size={22} />)}</span>
        priced by {PITCH.sources}
      </p>
      <div className="@container mt-4 text-center">
        {/* One line at every width: the size follows the page (the line is 8.26em wide in Big Shoulders 800). */}
        <h1 className="whitespace-nowrap font-display text-[length:clamp(40px,11.6cqi,180px)] font-extrabold uppercase leading-[0.86]">
          {PITCH.title.slice(0, -PITCH.mark.length)}<span className="momentum-word">{PITCH.mark}</span>
        </h1>
        {/* One line from small tablets up: 26.36em wide in Archivo 500, so 3.6cqi fits. Phones wrap it. */}
        <p className="mt-5 text-balance text-[19px] font-medium leading-snug tracking-[-0.01em] sm:whitespace-nowrap sm:text-[length:clamp(15px,3.6cqi,34px)] md:mt-7">
          {PITCH.hook} <span className="text-muted">{PITCH.sub}</span>
        </p>
      </div>
      {g ? <LiveMarket g={g} h={h} />
        : <p className="mt-10 text-center text-[15px] text-muted">{h.loading ? 'Loading markets' : 'No game is priced right now.'}</p>}
    </section>
  )
}

/**
 * The momentum line from the slate: each venue's share (the home side's win
 * chance plus half the draw, its prices scaled to add up to one), then the
 * middle of them. The same number Swing and Perps trade on, out of 100.
 */
function useMomentum(g: Game): { home: number; venues: Venue[] } | null {
  const odds = useOdds(g)
  const all = usePriced()
  return useMemo(() => {
    const xs = all.flatMap((v) => {
      const o = odds[v]
      const s = o && shareOf({ home: o.home ?? undefined, away: o.away ?? undefined, draw: o.draw ?? undefined }, g.league === 'epl')
      return s === null || s === undefined ? [] : [{ v, s }]
    })
    if (!xs.length) return null
    const sorted = xs.map((x) => x.s).sort((p, q) => p - q), m = sorted.length >> 1
    return { home: sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2, venues: xs.map((x) => x.v) }
  }, [odds, all, g.league])
}

/**
 * The market to trade now, kept to one idea: who has the momentum (the two
 * sides of the line, as a tug of war), and one question to act on, who gains
 * in the next five minutes. Perps sits beside it as the second way in.
 */
function LiveMarket({ g, h }: { g: Game; h: HomeData }) {
  const m = useMomentum(g)
  const left = useWindowLeft()
  const [a, b] = sidesOf(g)
  const scored = g.score && g.status !== 'scheduled'
  const mine = h.held.get(g.id) ?? []
  const of = (s: 'home' | 'away') => (m === null ? null : s === 'home' ? m.home : 1 - m.home)
  const share = of(a)
  return (
    <section aria-label="The market to trade now" className="puff mt-10 overflow-hidden rounded-[28px] md:mt-14">
      <Link href={swing(g)} className="block p-5 transition-colors hover:bg-tint/[0.02] md:p-8">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[13px] text-muted">
          <p className="flex items-center gap-1.5" suppressHydrationWarning>
            {g.status === 'live' && <span className="size-1.5 rounded-full bg-down animate-live" />}
            {g.status === 'live' ? 'Live now' : 'Up next'} · {LEAGUE_LABEL[g.league]} · {status(g)}
          </p>
          <p suppressHydrationWarning>
            {h.replayMode ? 'A Swing window every 20 seconds' : <>This Swing window closes in <span className="font-medium tabular-nums text-ink">{mmss(left)}</span></>}
          </p>
        </div>

        <div className="mt-6 flex items-end justify-between gap-4">
          {([a, b] as const).map((s, i) => {
            const v = of(s)
            const ahead = v !== null && v > 0.5
            return (
              <div key={s} className={clsx('min-w-0', i && 'text-right')}>
                <p className={clsx('flex items-center gap-2.5', i && 'flex-row-reverse')}>
                  <TeamBall team={g[s]} size={34} />
                  <span className="truncate text-[17px] font-medium md:text-[19px]">{g[s].short}</span>
                  {scored && <span className="text-[17px] font-semibold tabular-nums text-muted md:text-[19px]">{g.score![s]}</span>}
                </p>
                <p className={clsx('mt-3 text-[56px] font-semibold leading-none tracking-[-0.04em] tabular-nums md:text-[76px]', ahead ? 'text-ink' : 'text-second')}>
                  {v === null ? '-' : <Tick k={Math.round(v * 1000)}>{Math.round(v * 100)}</Tick>}
                </p>
              </div>
            )
          })}
        </div>

        <div className="relative mt-5 h-3 overflow-hidden rounded-full bg-faint" aria-hidden>
          {share !== null && <div className="h-full rounded-r-full bg-accent transition-[width] duration-700" style={{ width: `${share * 100}%` }} />}
          <span className="absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 bg-page" />
        </div>
        <p className="mt-2.5 flex items-center justify-between gap-3 text-[13px] text-muted">
          <span>Momentum, out of 100</span>
          {m && <span className="flex items-center gap-1.5">from <span className="flex -space-x-1">{m.venues.map((v) => <VenueIcon key={v} venue={v} size={16} />)}</span></span>}
        </p>
      </Link>

      <div className="flex flex-col gap-4 border-t border-line p-5 md:flex-row md:items-center md:justify-between md:px-8 md:py-6">
        <p className="text-[22px] font-medium leading-tight tracking-tight md:text-[26px]">Who gains in the next five minutes?</p>
        <div className="grid grid-cols-2 gap-2 md:flex">
          {([a, b] as const).map((s) => (
            <Link key={s} href={swing(g)} className={clsx('flex h-14 min-w-0 items-center justify-center gap-1.5 truncate rounded-[14px] px-6 text-[16px] font-semibold md:min-w-[150px]', s === 'home' ? 'pill-yes' : 'pill-no')}>
              {g[s].short} {s === 'home' ? '▲' : '▼'}
            </Link>
          ))}
          <Link href={perps(g)} className="pill col-span-2 flex h-14 items-center justify-center gap-1.5 rounded-[14px] px-5 text-[15px] font-semibold text-second">
            Or ride it at 5x
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="m9 6 6 6-6 6" /></svg>
          </Link>
        </div>
      </div>
      {mine.length > 0 && (
        <Link href={perps(g)} className="flex items-center justify-between border-t border-line px-5 py-3.5 text-[14px] text-second hover:bg-tint/[0.03] hover:text-ink md:px-8">
          <span>You hold {mine.length} {mine.length === 1 ? 'bet' : 'bets'} here: lock the profit</span>
          <Pnl value={exposure(mine).pnlUsd} className="font-medium" />
        </Link>
      )}
    </section>
  )
}

type Tab = 'yours' | 'live' | 'next' | 'done'
const TAB_LABEL: Record<Tab, string> = { yours: 'Your games', live: 'Live', next: 'Up next', done: 'Results' }

/** Every game as a market, in tabs. */
function Markets({ h }: { h: HomeData }) {
  const lists: Record<Tab, Game[]> = {
    yours: h.games.filter((g) => h.held.has(g.id)),
    live: h.live, next: h.next, done: h.done,
  }
  const tabs = (['live', 'next', 'yours', 'done'] as const).filter((t) => lists[t].length > 0 || t === 'next')
  const [picked, setPicked] = useState<Tab | null>(null)
  const tab = picked && tabs.includes(picked) ? picked : tabs[0]!
  const list = lists[tab]
  return (
    <section aria-label="Markets">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[28px] font-medium tracking-tight md:text-[32px]">Markets</h2>
          <p className="text-[15px] text-muted">Every game’s index: the median of the venues, which Swing and Perps trade on.</p>
        </div>
        {h.leagues.length > 1 && (
          <Segmented label="League" value={h.league ?? 'all'} onChange={(v) => h.setLeague(v === 'all' ? null : v)}
            options={[['all', 'All'], ...h.leagues.map((l) => [l, LEAGUE_LABEL[l]] as const)]} />
        )}
      </div>
      <TextTabs className="mt-4" label="Games" value={tab} onChange={setPicked} options={tabs.map((t) => [t, TAB_LABEL[t], lists[t].length] as const)} />
      <div role="tabpanel" className="mt-4">
        {!list.length ? <p className="flat rounded-[20px] px-5 py-8 text-[15px] text-muted">{h.loading ? 'Loading games' : 'No games here right now.'}</p>
          : tab === 'next' ? <Days list={list} h={h} />
          : <Rows list={list} h={h} />}
      </div>
    </section>
  )
}

const FIRST = 8

function Days({ list, h }: { list: Game[]; h: HomeData }) {
  const [all, setAll] = useState(false)
  const shown = all ? list : list.slice(0, FIRST)
  return (
    <div className="flat overflow-hidden rounded-[20px]">
      {byDay(shown).map(([day, games]) => (
        <div key={day}>
          <h3 className="border-b border-line bg-tint/[0.03] px-4 py-2 text-[13px] text-muted md:px-5">{day}</h3>
          <ul className="divide-y divide-line">{games.map((g) => <li key={g.id}><Row g={g} h={h} /></li>)}</ul>
        </div>
      ))}
      <More n={list.length} all={all} setAll={setAll} />
    </div>
  )
}

function Rows({ list, h }: { list: Game[]; h: HomeData }) {
  const [all, setAll] = useState(false)
  return (
    <div className="flat overflow-hidden rounded-[20px]">
      <ul className="divide-y divide-line">{(all ? list : list.slice(0, FIRST)).map((g) => <li key={g.id}><Row g={g} h={h} /></li>)}</ul>
      <More n={list.length} all={all} setAll={setAll} />
    </div>
  )
}

function More({ n, all, setAll }: { n: number; all: boolean; setAll: (v: boolean) => void }) {
  if (n <= FIRST) return null
  return (
    <button onClick={() => setAll(!all)} className="h-12 w-full border-t border-line text-[15px] text-muted hover:text-ink">
      {all ? 'Show fewer' : `Show all ${n}`}
    </button>
  )
}

/** One game as a market: teams and score, the index for each result, and the way into Swing and Perps. */
function Row({ g, h }: { g: Game; h: HomeData }) {
  const [a, b] = sidesOf(g)
  const mine = h.held.get(g.id)
  const scored = g.score && g.status !== 'scheduled'
  const venues = usePriced()
  const odds = useOdds(g)
  const ix = resultsOf(g).map((r) => [r, indexPrice(odds, r, venues)] as const)
  const priced = g.status !== 'final' && ix.some(([, x]) => x)
  return (
    <div className="flex min-h-16 items-center gap-3 px-4 py-3 transition-colors hover:bg-tint/[0.03] md:px-5">
      <Link href={priced ? perps(g) : `/game/${g.id}`} className="flex min-w-0 flex-1 items-center gap-3">
        <span className="flex -space-x-2"><TeamBall team={g[a]} size={36} /><TeamBall team={g[b]} size={36} /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-medium tabular-nums">
            {g[a].short} {scored ? <>{g.score![a]}<span className="px-1 text-dim">-</span>{g.score![b]}</> : <span className="text-muted">{g.league === 'epl' ? 'v' : 'at'}</span>} {g[b].short}
          </span>
          <span className="flex items-center gap-1.5 text-[13px] text-muted" suppressHydrationWarning>
            {g.status === 'live' && <span className="size-1.5 rounded-full bg-down animate-live" />}
            <span className="truncate">{LEAGUE_LABEL[g.league]} · {status(g)}</span>
            {mine && <> · <Pnl value={exposure(mine).pnlUsd} className="font-medium" /></>}
          </span>
        </span>
        {priced && (
          <span className="flex shrink-0 gap-1" aria-label="Index for each result">
            {ix.map(([r, x]) => (
              <span key={r} className="w-12 text-center sm:w-14" title={x ? `Median of ${x.venues.map((v) => VENUE_LABEL[v]).join(', ')}` : undefined}>
                <span className="block text-[11px] text-muted">{resultCode(g, r)}</span>
                <span className="block text-[15px] font-medium tabular-nums">{x ? cents(x.price) : <span className="text-dim">-</span>}</span>
              </span>
            ))}
          </span>
        )}
      </Link>
      {priced ? (
        <span className="hidden shrink-0 items-center gap-4 md:flex">
          <Link href={swing(g)} className="text-[14px] font-medium text-second underline decoration-faint underline-offset-4 hover:text-ink hover:decoration-ink">Swing</Link>
          <Link href={perps(g)} className="text-[14px] font-medium text-ink underline decoration-faint underline-offset-4 hover:decoration-ink">Perps</Link>
        </span>
      ) : (
        <Link href={`/game/${g.id}`} aria-label="Open game" className="shrink-0 text-dim">
          <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="m9 6 6 6-6 6" /></svg>
        </Link>
      )}
    </div>
  )
}

/** The three ways to trade a game. Lock profit carries the wallet's own bets. */
function Products({ h }: { h: HomeData }) {
  const g = h.market
  return (
    <section aria-label="How to trade a game">
      <h2 className="text-[28px] font-medium tracking-tight md:text-[32px]">Three ways to trade a game</h2>
      <div className="mt-5 grid gap-4 md:grid-cols-3">
        <Card tag="Swing" title="Who gains, every five minutes" href={g ? swing(g) : null} cta="Play Swing" points={[
          'Pick the team you think gains in the next five minutes. Right pays $1 a share.',
          'Gains means their chances rise: every venue’s price, in one number that moves with every play.',
          'A new window every five minutes, all game, on the middle of Polymarket, Kalshi and World.',
        ]} />
        <Card tag="Perps" title="Win chance, up to 5x" href={g ? perps(g) : null} cta="Open perps" accent points={[
          'Phoenix’s order book, margin, funding and liquidation, on a team’s chance to win.',
          'Orders that fire on a play: “close if they score”, “go long when we do”.',
          'Goal guard: after a score nobody is liquidated until the venues agree on the new price.',
        ]} />
        <LockCard h={h} />
      </div>
      <p className="mt-5 flex items-center gap-2 text-[14px] text-muted">
        <svg viewBox="0 0 24 24" className="size-4 shrink-0 text-accent" fill="currentColor" aria-hidden><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg>
        One-tap: approve once in Solflare, then every order is one tap. The session key can’t withdraw, and stops at its time and caps.
      </p>
    </section>
  )
}

function Card({ tag, title, points, href, cta, accent }: { tag: string; title: string; points: string[]; href: string | null; cta: string; accent?: boolean }) {
  return (
    <article className="puff flex flex-col rounded-[24px] p-5">
      <p className="text-[13px] font-semibold text-accent">{tag}</p>
      <h3 className="mt-1 text-[22px] font-medium leading-tight tracking-tight">{title}</h3>
      <ul className="mt-4 flex-1 space-y-2.5 text-[15px] leading-snug text-second">
        {points.map((p) => <li key={p} className="flex gap-2"><span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-dim" />{p}</li>)}
      </ul>
      {href && <Link href={href} className={clsx('mt-5 flex h-12 items-center justify-center rounded-[14px] text-[15px] font-medium', accent ? 'pill-accent' : 'pill')}>{cta}</Link>}
    </article>
  )
}

/** Lock profit, with the wallet's own bets on other venues when there are any. */
function LockCard({ h }: { h: HomeData }) {
  const p = profit(h)
  const best = [...h.held.keys()].map((id) => h.all.find((g) => g.id === id)).find((g): g is Game => !!g && g.status !== 'final')
  const empty = h.empty && !h.readingWallet
  return (
    <article className="puff flex flex-col rounded-[24px] p-5">
      <p className="text-[13px] font-semibold text-accent">Lock profit</p>
      <h3 className="mt-1 text-[22px] font-medium leading-tight tracking-tight">Bank a bet you hold anywhere</h3>
      {empty ? (
        <>
          <p className="mt-4 flex-1 text-[15px] leading-snug text-second">
            Bills Yes on World at 38¢, and now they’re 70¢? Short them here and take +$44.80 whichever way it ends. Your bet stays where it is.
          </p>
          <button onClick={h.addWallet} className="pill mt-5 h-12 rounded-[14px] text-[15px] font-medium">Add wallet</button>
          <p className="mt-2 text-[12px] text-dim">{h.readingWallet ? 'Reading this wallet' : 'Reads World, Polymarket and Kalshi bets. Nothing moves.'}</p>
        </>
      ) : (
        <>
          <p className="mt-4 text-[13px] text-muted">{p.label}</p>
          <p className="text-[36px] font-normal leading-none tracking-tight tabular-nums">
            {h.e.pnlUsd === null ? <Tick k={Math.round(h.worth * 100)}>{p.text}</Tick> : <Tick k={Math.round(h.e.pnlUsd * 100)}><Pnl value={h.e.pnlUsd} /></Tick>}
          </p>
          <p className="mt-2 flex-1 text-[15px] text-second">{h.positions.length} {h.positions.length === 1 ? 'bet' : 'bets'} on {h.held.size} {h.held.size === 1 ? 'game' : 'games'}, across other venues. Lock any of it so full time pays the same either way.</p>
          {best && <Link href={perps(best)} className="pill-accent mt-5 flex h-12 items-center justify-center rounded-[14px] text-[15px] font-medium">Lock profit on {best.home.short} v {best.away.short}</Link>}
        </>
      )}
    </article>
  )
}
