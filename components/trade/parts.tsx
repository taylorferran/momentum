'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import clsx from 'clsx'
import { useState, type ReactNode } from 'react'
import { VENUE_LABEL } from '@/lib/model/types'
import { cents } from '@/lib/model/format'
import { DEFAULT_LIMITS, type Limits } from '@/lib/client/session'
import { AGREE, type Feed, type Result } from '@/lib/sim/feed'
import { feedOf, health, money } from '@/lib/sim/exchange'
import { TeamBall } from '../kit'
import { Sheet, VenueIcon } from '../ui'
import { WalletPicker } from '../Nav'
import { useGame } from '../screens/data'
import { sidesOf } from '../screens/home'
import { useExchange } from './exchange'
import { FundsSheet, type FundsMode } from './Funds'

/** Overview, Swing, Perps: the three pages of one game. */
export function GameTabs({ className }: { className?: string }) {
  const { game } = useGame()
  const path = usePathname()
  const base = `/game/${game.id}`
  const tabs = [[`${base}/perps`, 'Perps'], [`${base}/swing`, 'Swing'], [base, 'Overview']] as const
  return (
    <nav aria-label="Game pages" className={clsx('scrollbar-hide -mx-4 flex gap-1 overflow-x-auto px-4', className)}>
      {tabs.map(([href, label]) => {
        const on = path === href
        return (
          <Link key={href} href={href} aria-current={on ? 'page' : undefined}
            className={clsx('flex h-9 shrink-0 items-center gap-1.5 rounded-full px-4 text-[15px] font-medium transition-colors', on ? 'pill-on' : 'text-muted hover:text-ink')}>
            {label}
          </Link>
        )
      })}
    </nav>
  )
}

/** A compact game header for the trading pages: teams, score, clock, tabs and the one-tap switch. */
export function GameBar() {
  const { game: g } = useGame()
  const [a, b] = sidesOf(g)
  const scored = g.score && g.status !== 'scheduled'
  return (
    <header className="mb-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Link href="/" aria-label="All games" className="pill grid size-9 shrink-0 place-items-center rounded-full">
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="m15 6-6 6 6 6" /></svg>
          </Link>
          <span className="flex shrink-0 -space-x-2.5"><TeamBall team={g[a]} size={34} /><TeamBall team={g[b]} size={34} /></span>
          <div className="min-w-0">
            <p className="truncate text-[17px] font-medium tracking-tight tabular-nums">
              {g[a].short} {scored ? <span>{g.score![a]}<span className="px-1 text-dim">-</span>{g.score![b]}</span> : <span className="text-muted">{g.league === 'epl' ? 'v' : 'at'}</span>} {g[b].short}
            </p>
            <p className="flex items-center gap-1.5 text-[13px] text-muted">
              {g.status === 'live' && <span className="size-1.5 rounded-full bg-down animate-live" />}
              {g.status === 'live' ? [g.score?.period, g.score?.clock].filter(Boolean).join(' ') || 'Live' : g.status === 'final' ? 'Full time' : 'Not started'}
            </p>
          </div>
        </div>
        <OneTap />
      </div>
      <GameTabs className="mt-4" />
    </header>
  )
}

/** Pick which result's market to trade: home, away, and the draw in soccer. */
export function ResultPicker({ className }: { className?: string }) {
  const x = useExchange()
  return (
    <div role="group" aria-label="Market" className={clsx('flex gap-1.5', className)}>
      {x.fs.feeds.map((f) => (
        <button key={f.result} onClick={() => x.setPick(f.result)} aria-pressed={x.pick === f.result}
          className={clsx('flex h-10 items-center gap-2 rounded-full px-3.5 text-[14px] font-medium', x.pick === f.result ? 'pill-on' : 'pill text-second')}>
          {f.label}
          <span className={clsx('tabular-nums', x.pick === f.result ? 'text-page/60' : 'text-muted')}>{cents(f.price)}</span>
        </button>
      ))}
    </div>
  )
}

/** The picked result's Feed, or the first. */
export function usePicked(): Feed {
  const x = useExchange()
  return feedOf(x.fs, x.pick) ?? x.fs.feeds[0]!
}

export const STATUS_TEXT = { live: 'Live', halted: 'Halted', final: 'Settled' } as const

/** Each venue's price for the result, the median that is the Feed, and its state. The goal guard shows here. */
export function VenueStrip({ feed, className }: { feed: Feed; className?: string }) {
  const x = useExchange()
  return (
    <div className={clsx('flat rounded-[20px] p-4', className)}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13px] text-muted">Index: median of the venues</p>
        <FeedBadge feed={feed} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2">
        {feed.venues.map((v) => (
          <span key={v.venue} className="flex items-center gap-2 text-[15px]">
            <VenueIcon venue={v.venue} size={20} />
            <span className="text-second">{VENUE_LABEL[v.venue]}</span>
            <span className="font-medium tabular-nums">{cents(v.price)}</span>
          </span>
        ))}
        {!feed.venues.length && <span className="text-[15px] text-muted">No venue is quoting this result.</span>}
        <span className="ml-auto flex items-baseline gap-2">
          <span className="text-[13px] text-muted">Median</span>
          <span className="text-[22px] font-medium tracking-tight tabular-nums">{cents(feed.price)}</span>
        </span>
      </div>
      {feed.venues.length === 1 && <p className="mt-2 text-[13px] text-muted">One venue only right now, so the index is that venue’s price.</p>}
      {feed.spread !== null && feed.venues.length > 1 && (
        <p className="mt-2 text-[13px] text-muted">Spread between venues {cents(feed.spread)} {feed.spread > AGREE ? '(over the 8¢ the Feed allows)' : ''}</p>
      )}
      {feed.status === 'halted' && <p role="status" className="mt-3 rounded-[12px] bg-warn/10 px-3 py-2 text-[14px] text-warn">{feed.reason}. Orders wait, nobody is liquidated, and the house pulls its quotes until the Feed is Live again.</p>}
      {x.replay && <p className="mt-2 text-[12px] text-dim">Replay: a {x.fs.twapS}s TWAP and {x.fs.windowS}s Swing windows, so a whole game fits in a few minutes.</p>}
    </div>
  )
}

export function FeedBadge({ feed }: { feed: Feed }) {
  const tone = feed.status === 'live' ? 'bg-up/10 text-up' : feed.status === 'halted' ? 'bg-warn/10 text-warn' : 'bg-tint/[0.06] text-second'
  return (
    <span className={clsx('inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-semibold', tone)}>
      {feed.status === 'live' && <span className="size-1.5 rounded-full bg-up animate-live" />}
      {feed.status === 'halted' && feed.reason?.startsWith('Goal guard') ? 'Goal guard' : STATUS_TEXT[feed.status]}
    </span>
  )
}

/** The trading account: on devnet the one balance everything trades from, with deposit and withdraw; in a replay the practice balance. */
export function AccountCard({ children }: { children?: ReactNode }) {
  const x = useExchange()
  if (x.chain) return <ChainAccount>{children}</ChainAccount>
  return (
    <section aria-label="Trading account" className="puff rounded-[24px] p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[13px] text-muted">Practice account</p>
          <p className="text-[28px] font-medium tracking-tight tabular-nums">{money(x.acct.cash)}</p>
        </div>
        <button onClick={() => (x.wallet ? void x.faucet() : x.setNeedWallet(true))} className="pill h-10 rounded-full px-4 text-[14px] font-medium">
          {x.wallet ? 'Get 1,000 practice USDC' : 'Connect Solflare'}
        </button>
      </div>
      {children}
      <p className="mt-3 text-[12px] leading-snug text-dim">A replay trades on a practice account in this browser, simulated against the house’s quotes. No real money.</p>
    </section>
  )
}

function ChainAccount({ children }: { children?: ReactNode }) {
  const x = useExchange()
  const h = x.cg?.holder ?? null
  const [funds, setFunds] = useState<FundsMode | null>(null)
  return (
    <section aria-label="Trading account" className="puff rounded-[24px] p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[13px] text-muted">Balance</p>
          <p className="text-[28px] font-medium tracking-tight tabular-nums">{h ? money(health(x.acct, x.fs).ec) : '-'}</p>
          {h && !h.cross.acct && <p className="text-[13px] text-muted">Deposit to start trading.</p>}
        </div>
        {!x.wallet && <button onClick={() => x.setNeedWallet(true)} className="pill-accent h-10 rounded-full px-4 text-[14px] font-medium">Connect Solflare</button>}
      </div>
      {x.wallet && (
        <div className="mt-3 flex gap-1.5">
          <button onClick={() => setFunds('deposit')} className="pill-accent h-9 flex-1 rounded-full text-[13px] font-medium">Deposit</button>
          <button onClick={() => setFunds('withdraw')} className="pill h-9 flex-1 rounded-full text-[13px] font-medium">Withdraw</button>
        </div>
      )}
      {children}
      <p className="mt-3 text-[12px] leading-snug text-dim">Swing and Perps trade from this balance and winnings come back to it on their own. No fees in SOL.</p>
      {funds && <FundsSheet start={funds} onClose={() => setFunds(null)} />}
    </section>
  )
}

/** "One-tap on · $750 left · ends 23:10", or the switch to turn it on. */
export function OneTap() {
  const x = useExchange()
  const [open, setOpen] = useState(false)
  const s = x.session
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label={s ? 'One-tap trading is on' : 'Turn on one-tap trading'}
        className={clsx('flex h-10 items-center gap-2 rounded-full px-4 text-[14px] font-medium', s ? 'pill-on' : 'pill')}>
        <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" aria-hidden><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg>
        {s ? <span className="tabular-nums">One-tap · {money(Math.max(0, s.limits.total - s.spent))} left</span> : 'One-tap off'}
      </button>
      {open && <OneTapSheet onClose={() => setOpen(false)} />}
      {x.needWallet && <WalletPicker onClose={() => x.setNeedWallet(false)} />}
    </>
  )
}

const HOURS = [1, 4, 12] as const
const PER = [50, 250, 1000] as const
const TOTAL = [250, 1000, 5000] as const

function OneTapSheet({ onClose }: { onClose: () => void }) {
  const x = useExchange()
  const [l, setL] = useState<Limits>(x.session?.limits ?? DEFAULT_LIMITS)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const s = x.session
  const choice = <K extends keyof Limits>(k: K, opts: readonly number[], fmt: (n: number) => string) => (
    <div role="group" aria-label={k} className="mt-2 grid grid-cols-3 gap-2">
      {opts.map((n) => (
        <button key={n} onClick={() => setL({ ...l, [k]: n })} aria-pressed={l[k] === n}
          className={clsx('h-11 rounded-[12px] text-[14px] font-medium tabular-nums', l[k] === n ? 'pill-on' : 'pill')}>{fmt(n)}</button>
      ))}
    </div>
  )
  return (
    <Sheet label="One-tap trading" onClose={onClose}>
      <h2 className="text-[24px] font-medium tracking-tight">One-tap trading</h2>
      {s ? (
        <>
          <p className="mt-1 text-[15px] text-second">On. Orders are signed in this browser by a session key, with no Solflare popup.</p>
          <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-[15px]">
            <div><dt className="text-[13px] text-muted">Ends</dt><dd className="tabular-nums">{new Date(s.expires).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</dd></div>
            <div><dt className="text-[13px] text-muted">Used</dt><dd className="tabular-nums">{money(s.spent)} of {money(s.limits.total)}</dd></div>
            <div><dt className="text-[13px] text-muted">Per order</dt><dd className="tabular-nums">up to {money(s.limits.perOrder)}</dd></div>
            <div><dt className="text-[13px] text-muted">Session key</dt><dd className="truncate font-mono text-[13px]">{s.key.slice(0, 6)}…{s.key.slice(-4)}</dd></div>
          </dl>
          <button onClick={() => { void x.endSession(); onClose() }} className="pill mt-5 h-12 w-full rounded-[14px] text-[15px] font-medium">Turn off and forget the key</button>
        </>
      ) : (
        <>
          <p className="mt-1 text-[15px] text-second">Approve once in Solflare, then every Swing and Perps order is one tap. Games move fast: a goal reprices everything in seconds.</p>
          <ul className="mt-4 space-y-1.5 text-[14px] text-second">
            <li>· A key is made in this browser and never leaves it.</li>
            <li>· It can place and cancel orders. It can’t withdraw.</li>
            <li>· It stops at its end time or its caps; anything over a cap asks Solflare.</li>
          </ul>
          <p className="mt-5 text-[13px] font-medium">Lasts</p>
          {choice('hours', HOURS, (n) => `${n} hour${n > 1 ? 's' : ''}`)}
          <p className="mt-4 text-[13px] font-medium">Most per order</p>
          {choice('perOrder', PER, (n) => `$${n.toLocaleString()}`)}
          <p className="mt-4 text-[13px] font-medium">Most in total</p>
          {choice('total', TOTAL, (n) => `$${n.toLocaleString()}`)}
          {x.canSession === false && <p role="alert" className="mt-4 text-[14px] text-down">This browser can’t hold a session key (it needs Ed25519 in WebCrypto). Each order will ask Solflare.</p>}
          {error && <p role="alert" className="mt-4 text-[14px] text-down">{error}</p>}
          <button disabled={busy || x.canSession === false}
            onClick={async () => { setBusy(true); setError(null); const e = await x.startSession(l); setBusy(false); if (e) setError(e); else onClose() }}
            className="pill-accent mt-5 h-13 w-full rounded-[14px] py-3.5 text-[16px] font-medium disabled:opacity-60">
            {busy ? 'Check Solflare' : x.wallet ? 'Approve in Solflare' : 'Connect Solflare'}
          </button>
          <p className="mt-2 text-center text-[12px] text-dim">{x.chain ? 'This approval lets the key trade from your account, on Swing and Perps. It can’t withdraw. Fees are on us.' : 'In a replay the key signs practice orders.'}</p>
        </>
      )}
    </Sheet>
  )
}

/** The latest fill, trigger or payout, for a few seconds. */
export function Toast() {
  const x = useExchange()
  if (!x.toast) return null
  return (
    <div key={x.toast.id} role="status" className="puff fixed left-1/2 top-20 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 rounded-[18px] px-4 py-3 animate-drop">
      <p className={clsx('text-[15px] font-medium', x.toast.tone === 'up' ? 'text-up' : x.toast.tone === 'down' ? 'text-down' : 'text-ink')}>{x.toast.text}</p>
      {x.toast.href && <a href={x.toast.href} target="_blank" rel="noreferrer" className="text-[13px] text-accent">View on Solana Explorer</a>}
    </div>
  )
}

/** Countdown text: "4:12". */
export function clock(s: number): string {
  const n = Math.max(0, Math.ceil(s))
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`
}

export const resultName = (r: Result, feeds: Feed[]) => feeds.find((f) => f.result === r)?.short ?? r

/** On the overview: the index for each result, and the way into Swing and Perps. */
export function TradeTeaser() {
  const x = useExchange()
  const { game } = useGame()
  const live = x.fs.feeds.some((f) => f.status !== 'final' && f.price !== null)
  if (!live) return null
  return (
    <section aria-label="Swing and Perps" className="puff rounded-[24px] p-5">
      <p className="text-[13px] text-muted">Trade the momentum</p>
      <ul className="mt-2 space-y-1.5">
        {x.fs.feeds.map((f) => (
          <li key={f.result} className="flex items-center justify-between text-[15px]">
            <span>{f.label}</span>
            <span className="flex items-center gap-2 tabular-nums"><span className="font-medium">{cents(f.price)}</span><FeedBadge feed={f} /></span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[12px] text-muted">The median of the venues: what Swing and Perps settle on.</p>
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Link href={`/game/${game.id}/swing`} className="pill flex h-11 flex-col items-center justify-center rounded-[14px] text-[14px] font-medium leading-tight">
          Swing<span className="text-[11px] font-normal text-muted">Up or Down, {Math.round(x.fs.windowS / 60) || x.fs.windowS + 's'}{x.fs.windowS >= 60 ? ' min' : ''}</span>
        </Link>
        <Link href={`/game/${game.id}/perps`} className="pill-accent flex h-11 flex-col items-center justify-center rounded-[14px] text-[14px] font-medium leading-tight">
          Perps<span className="text-[11px] font-normal text-on-accent/70">up to 5x</span>
        </Link>
      </div>
    </section>
  )
}
