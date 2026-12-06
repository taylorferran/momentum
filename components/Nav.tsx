'use client'

import Link from 'next/link'
import clsx from 'clsx'
import { usePathname } from 'next/navigation'
import { useEffect, useState, type ReactNode } from 'react'
import type { Wallet } from '@wallet-standard/base'
import { ADDRESS_RE, useLive } from '@/lib/client/live'
import { listWallets, onWalletsChange, SOLFLARE_URL } from '@/lib/client/wallet'
import { friendly } from '@/lib/client/trade'
import { shortWallet } from '@/lib/model/format'
import { Sheet } from './ui'
import { useBalances } from '@/lib/client/chain'
import { Wordmark } from './brand'
import { FundsSheet } from './trade/Funds'

const ICON: Record<'games' | 'positions' | 'replay' | 'back' | 'status', string> = {
  games: 'M4 5h16v6H4zM4 15h7v4H4zM15 15h5v4h-5z',
  positions: 'M4 18l5-6 4 3 7-9M15 6h5v5',
  replay: 'M8 5v14l11-7z',
  back: 'M9 6l-6 6 6 6M3 12h18',
  status: 'M5 12a7 7 0 0 1 14 0M8.5 13.5a4 4 0 0 1 7 0M12 17h.01',
}
const Icon = ({ name }: { name: keyof typeof ICON }) => (
  <svg viewBox="0 0 24 24" className="size-5" fill={name === 'replay' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={ICON[name]} /></svg>
)

function useStatus() {
  const { state, link } = useLive()
  const down = state?.meta.sources.filter((s) => s.state === 'error').length ?? 0
  const mode = state?.meta.mode
  const text = link === 'lost' ? 'Reconnecting' : down ? `${down} source${down > 1 ? 's' : ''} down` : mode === 'replay' ? 'Replay' : mode === 'mock' ? 'Sample data' : 'Live'
  return { text, tone: link !== 'open' ? 'bg-neutral-500 animate-live' : down ? 'bg-info' : mode === 'live' ? 'bg-down animate-live' : 'bg-accent' }
}

/** Where everything is: the games, your positions, and your wallet. Same on every page. */
export function TopBar() {
  const { state, wallet, viewing } = useLive()
  const path = usePathname()
  const [sheet, setSheet] = useState<'account' | 'status' | 'funds' | null>(null)
  const status = useStatus()
  const meta = state?.meta
  const n = Object.values(state?.positions ?? {}).filter((p) => p.status !== 'settled').length
  const address = viewing ?? wallet?.account.address ?? null

  return (
    <header className="site-top sticky top-0 z-40 border-b border-line/60 bg-page/80 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-[1240px] items-center gap-6 px-4 md:px-8">
        <Link href="/" aria-label="Momentum Markets, all markets" className="flex min-h-11 items-center gap-2">
          <Wordmark short />
        </Link>
        <nav aria-label="Main" className="hidden items-center gap-5 md:flex">
          <NavLink href="/" on={path === '/' || !!path?.startsWith('/game/')}>Markets</NavLink>
          <NavLink href="/positions" on={path === '/positions'}>My positions{n > 0 && <span className="ml-1 tabular-nums text-dim">{n}</span>}</NavLink>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          {meta && (
            <button onClick={() => setSheet('status')} className="hidden h-9 items-center gap-2 rounded-[10px] px-3 text-[14px] text-muted hover:text-ink md:flex">
              <span className={clsx('size-1.5 rounded-full', status.tone)} /> {status.text}
            </button>
          )}
          {meta?.mode === 'live' && address && <Money address={address} open={wallet && !viewing ? () => setSheet('funds') : undefined} />}
          {meta?.mode === 'live' && wallet && !viewing && (
            <button onClick={() => setSheet('funds')} className="pill-accent flex h-9 items-center rounded-[10px] px-3.5 text-[14px] font-medium">Deposit</button>
          )}
          {meta?.mode === 'live' ? (
            <button onClick={() => setSheet('account')}
              className={clsx('flex h-9 items-center gap-2 rounded-[10px] px-4 text-[14px] font-medium tabular-nums', address ? 'pill' : 'pill-accent')}>
              {address ? <><span aria-hidden className={clsx('size-4 rounded-full', viewing ? 'ball' : 'ball-accent')} />{shortWallet(address)}</> : 'Add wallet'}
            </button>
          ) : meta ? <span className="pill flex h-9 items-center rounded-[10px] px-3.5 text-[14px] text-second">Paper account</span> : null}
        </div>
      </div>
      {sheet === 'account' && <AccountSheet onClose={() => setSheet(null)} />}
      {sheet === 'status' && <StatusSheet onClose={() => setSheet(null)} />}
      {sheet === 'funds' && <FundsSheet onClose={() => setSheet(null)} />}
    </header>
  )
}

/** The one figure: what the trading account holds (collateral plus open P&L), on devnet. Opens the funds sheet. */
function Money({ address, open }: { address: string; open?: () => void }) {
  const b = useBalances(address)
  const fmt = (n: number | undefined) => (n === undefined ? '-' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
  const inner = (
    <>
      <span className="text-[11px] text-muted">Balance</span>
      <span className="mt-0.5 text-[14px] font-medium tabular-nums text-ink">{fmt(b?.portfolio)}</span>
    </>
  )
  const cell = 'flex h-9 flex-col justify-center rounded-[10px] px-2.5 text-right leading-none'
  return open
    ? <button onClick={open} className={clsx(cell, 'hover:bg-tint/[0.06]')} aria-label={`Balance ${fmt(b?.portfolio)}`} title="Your trading account: everything you trade with">{inner}</button>
    : <span className={cell} aria-label={`Balance ${fmt(b?.portfolio)}`}>{inner}</span>
}

function NavLink({ href, on, children }: { href: string; on: boolean; children: ReactNode }) {
  return <Link href={href} aria-current={on ? 'page' : undefined} className={clsx('flex h-9 items-center text-[16px] transition-colors', on ? 'text-ink' : 'text-muted hover:text-ink')}>{children}</Link>
}

/** Phones: the same places, under the thumb. */
export function BottomNav() {
  const { state, replaying, setReplaying } = useLive()
  const path = usePathname()
  const [status, setStatus] = useState(false)
  const s = useStatus()
  const demo = state?.meta.demo
  const item = 'relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 rounded-[16px] text-[11px] font-medium'
  return (
    <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-40 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:hidden">
      <div className="puff flex rounded-[20px] p-1">
        <Link href="/" aria-current={path === '/' ? 'page' : undefined} className={clsx(item, path === '/' || path?.startsWith('/game/') ? 'bg-tint/[0.08] text-ink' : 'text-dim')}><Icon name="games" />Markets</Link>
        <Link href="/positions" aria-current={path === '/positions' ? 'page' : undefined} className={clsx(item, path === '/positions' ? 'bg-tint/[0.08] text-ink' : 'text-dim')}><Icon name="positions" />My positions</Link>
        {demo && <button onClick={() => setReplaying(true, `/game/${demo.gameId}`)} className={clsx(item, 'text-dim')}><Icon name="replay" />Replay</button>}
        {replaying && <button onClick={() => setReplaying(false, '/')} className={clsx(item, 'text-dim')}><Icon name="back" />Back to live</button>}
        <button onClick={() => setStatus(true)} className={clsx(item, 'text-dim')}><span className={clsx('absolute right-[28%] top-2 size-1.5 rounded-full', s.tone)} /><Icon name="status" />Sources</button>
      </div>
      {status && <StatusSheet onClose={() => setStatus(false)} />}
    </nav>
  )
}

function StatusSheet({ onClose }: { onClose: () => void }) {
  const { state, setReplaying } = useLive()
  const meta = state?.meta
  if (!meta) return null
  return (
    <Sheet label="Data sources" onClose={onClose}>
      <h2 className="text-[24px] font-medium tracking-tight">Where this comes from</h2>
      <p className="mt-1 text-sm text-muted">
        {meta.mode === 'live' ? 'Every source, and whether it is answering.' : meta.mode === 'replay' ? 'A recorded game. Trades here are paper trades.' : 'Everything on screen is sample data.'}
      </p>
      <ul className="mt-4 space-y-2">
        {meta.sources.map((s) => (
          <li key={s.id} className="well flex items-center justify-between gap-4 rounded-[14px] px-4 py-3 text-sm">
            <span className="flex items-center gap-2.5 font-medium"><span className={clsx('size-2 shrink-0 rounded-full', s.state === 'ok' ? 'bg-up' : s.state === 'error' ? 'bg-info' : 'bg-neutral-600')} />{s.label}</span>
            <span className="text-right text-xs text-muted">
              {s.state === 'ok' ? s.detail ?? 'Up to date' : s.state === 'loading' ? 'Loading' : s.state === 'off' ? `Off. ${s.detail ?? ''}` : `Not answering: ${s.detail ?? ''}`}
            </span>
          </li>
        ))}
      </ul>
      {meta.demo && (
        <button onClick={() => { onClose(); setReplaying(true, `/game/${meta.demo!.gameId}`) }} className="pill mt-4 h-12 w-full rounded-[14px] text-sm font-medium">Replay {meta.demo.title}</button>
      )}
    </Sheet>
  )
}

function AlertsToggle() {
  const { alerts, setAlerts } = useLive()
  const [note, setNote] = useState<string | null>(null)
  return (
    <div className="well mt-3 rounded-[14px] p-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Alerts</p>
          <p className="mt-0.5 text-xs text-muted">When something touches your positions and this tab is in the background.</p>
        </div>
        <button role="switch" aria-checked={alerts} aria-label="Alerts" onClick={() => void setAlerts(!alerts).then(setNote)}
          className={clsx('relative h-8 w-14 shrink-0 rounded-full transition-colors', alerts ? 'pill-accent' : 'pill')}>
          <span className={clsx('absolute left-1 top-1 size-6 rounded-full shadow transition-transform', alerts ? 'translate-x-6 bg-on-accent' : 'bg-ink')} />
        </button>
      </div>
      {note && <p role="status" className="mt-2 text-xs text-second">{note}</p>}
    </div>
  )
}

/** One place for the wallet: connect one, or look at any address. */
function AccountSheet({ onClose }: { onClose: () => void }) {
  const { wallet, viewing, view, disconnect } = useLive()
  const [copied, setCopied] = useState(false)
  const address = viewing ?? wallet?.account.address ?? null
  const share = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}?wallet=${address}`)
      setCopied(true)
      setTimeout(() => setCopied(false), 2_000)
    } catch { /* clipboard blocked: the address bar still works */ }
  }
  if (!address) return <WalletPicker onClose={onClose} paste />
  return (
    <Sheet label="Your wallet" onClose={onClose}>
      <p className="text-sm text-muted">{viewing ? 'Looking at, read only' : 'Connected'}</p>
      <h2 className="text-[24px] font-medium tracking-tight tabular-nums">{shortWallet(address)}</h2>
      <div className="mt-4 grid grid-cols-2 gap-2">
        <button onClick={() => void share()} className="pill h-12 rounded-[14px] text-sm font-medium">{copied ? 'Link copied' : 'Copy link'}</button>
        <button onClick={() => { if (viewing) view(null); else void disconnect(); onClose() }} className="pill h-12 rounded-[14px] text-sm font-medium">{viewing ? 'Stop looking' : 'Disconnect'}</button>
      </div>
      <AlertsToggle />
    </Sheet>
  )
}

/** Connect a wallet. With `paste`, or look at any address without connecting. */
export function WalletPicker({ onClose, paste }: { onClose: () => void; paste?: boolean }) {
  const { connect, view } = useLive()
  const [wallets, setWallets] = useState<Wallet[]>([])
  const [error, setError] = useState<string | null>(null)
  const [text, setText] = useState('')
  const value = text.trim()
  const ok = ADDRESS_RE.test(value)

  useEffect(() => {
    const read = () => setWallets(listWallets())
    read()
    return onWalletsChange(read)
  }, [])

  return (
    <Sheet label="Add a wallet" onClose={onClose}>
      <h2 className="text-[24px] font-medium tracking-tight">{paste ? 'Add your wallet' : 'Connect Solflare'}</h2>
      <p className="mt-1 text-sm text-muted">Your positions are read from it. Connecting doesn’t move anything.</p>
      <ul className="mt-5 space-y-2">
        {wallets.map((w) => (
          <li key={w.name}>
            <button className="pill flex h-14 w-full items-center gap-3 rounded-[14px] px-4 text-[15px] font-medium"
              onClick={() => connect(w).then(onClose).catch((e: Error) => setError(friendly(e.message)))}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={w.icon} alt="" className="size-7 rounded-lg" /> {w.name}
            </button>
          </li>
        ))}
      </ul>
      {wallets.length === 0 && (
        <div className="mt-2">
          <a href={SOLFLARE_URL} target="_blank" rel="noopener noreferrer" className="pill-accent flex h-14 w-full items-center justify-center rounded-[14px] text-[15px] font-medium">Get Solflare</a>
          <p className="mt-2 text-sm text-muted">Momentum Markets signs in with Solflare. Install it, then reload this page.</p>
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-second">{error}</p>}
      {paste && (
        <form className="mt-6 border-t border-line pt-5" onSubmit={(e) => { e.preventDefault(); if (ok) { view(value); onClose() } }}>
          <label htmlFor="address" className="text-sm font-medium">Or look at any wallet</label>
          <p className="mt-0.5 text-xs text-muted">Positions are public on Solana. This can’t trade.</p>
          <div className="well mt-3 flex items-center gap-2 rounded-[14px] p-1.5 pl-4">
            <input id="address" value={text} onChange={(e) => setText(e.target.value)} placeholder="Solana address" autoComplete="off" spellCheck={false}
              className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-dim" />
            <button disabled={!ok} className={clsx('h-10 rounded-[12px] px-5 text-sm font-medium', ok ? 'pill-accent' : 'bg-tint/[0.05] text-dim')}>Look</button>
          </div>
        </form>
      )}
    </Sheet>
  )
}
