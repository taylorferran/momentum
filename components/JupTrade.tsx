'use client'

import clsx from 'clsx'
import { useEffect, useState, type ReactNode } from 'react'
import type { Market, UnifiedPosition, ViewState } from '@/lib/model/types'
import { cents, count, usd } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import { buildBuy, buildSell, fillOf, FRESH_MS, friendlyJup, JUP_MIN_USD, place, saleEstimate, type BuiltOrder, type Fill } from '@/lib/client/jupiter'
import { WalletPicker } from './Nav'
import { Sheet, Spinner, VenueIcon } from './ui'

const PRESETS = [5, 10, 25]

interface Review { built: BuiltOrder; at: number; key: string }
interface Done {
  signature: string | null
  orderPubkey: string | null
  /** The wallet's positions already show the order went through. */
  shows: (s: ViewState | null) => boolean
}
type Busy = 'build' | 'sign' | 'send' | null

const BUSY_LABEL = { build: 'Getting the price', sign: 'Waiting for your wallet', send: 'Sending to Jupiter' } as const

const heldOn = (s: ViewState | null, marketId: string, side: 'yes' | 'no') =>
  Object.values(s?.positions ?? {}).filter((p) => p.marketId === marketId && p.side === side && p.status === 'open').reduce((n, p) => n + p.contracts, 0)

/** Buy YES or NO on a Polymarket row, through Jupiter. */
export function JupTradeSheet({ market, initialSide, onClose }: { market: Market; initialSide: 'yes' | 'no'; onClose: () => void }) {
  const { wallet, state } = useLive()
  const [side, setSide] = useState(initialSide)
  const [amount, setAmount] = useState('5')
  const [review, setReview] = useState<Review | null>(null)
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<Done | null>(null)
  const [picking, setPicking] = useState(false)

  const stake = Number(amount)
  const valid = Number.isFinite(stake) && stake >= JUP_MIN_USD && stake <= 10_000
  const price = side === 'yes' ? market.yesPrice : market.noPrice
  const key = `${side}|${amount}`
  const current = review?.key === key ? review : null
  const closed = market.status !== 'open'

  async function build(): Promise<BuiltOrder | null> {
    const built = await buildBuy(wallet!.account.address, market.id, side, stake)
    setReview({ built, at: Date.now(), key })
    return built
  }

  async function submit() {
    setError(null)
    if (!wallet) return setPicking(true)
    try {
      if (!current || Date.now() - current.at > FRESH_MS) {
        setBusy('build')
        const stale = !!current
        await build()
        if (stale) setError('Prices refreshed. Check them and confirm again.')
        return
      }
      setBusy('sign')
      const before = heldOn(state, market.id, side)
      const r = await place(wallet, current.built, () => setBusy('send'))
      setDone({ ...r, shows: (s) => heldOn(s, market.id, side) > before + 1e-6 })
    } catch (e) {
      setError(friendlyJup(e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  if (picking) return <WalletPicker onClose={() => setPicking(false)} />
  if (done) return <Finished done={done} onClose={onClose} title={market.title} sell={false} lead={`${side === 'yes' ? 'Yes' : 'No'} for ${usd(stake)} on`} />

  const cta = closed ? 'Trading closed'
    : !wallet ? 'Connect wallet'
    : !current ? 'Review order'
    : `Buy ${side === 'yes' ? 'Yes' : 'No'} for ${usd(stake)}`
  return (
    <Sheet label={`Trade ${market.title}`} onClose={onClose} locked={!!busy}>
      <Head title={market.title} onClose={onClose} busy={!!busy} />

      <div role="group" aria-label="Side" className="mt-4 flex items-baseline gap-4">
        {(['yes', 'no'] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} aria-pressed={side === s} disabled={!!busy}
            className={clsx('text-[24px] tracking-tight tabular-nums transition-colors', side === s ? (s === 'yes' ? 'text-yes' : 'text-no') : 'text-[#a3a3a8] hover:text-second')}>
            {s === 'yes' ? 'Yes' : 'No'} <span className="text-[17px]">{cents(s === 'yes' ? market.yesPrice : market.noPrice)}</span>
          </button>
        ))}
      </div>

      <div className="well mt-3 flex items-center justify-between gap-3 rounded-[16px] px-4 py-4">
        <label htmlFor={`jup-${market.id}`} className="text-[15px] text-second">You pay</label>
        <div className="flex items-baseline justify-end text-[32px] font-medium tracking-tight tabular-nums">
          <span>$</span>
          <input id={`jup-${market.id}`} inputMode="decimal" autoComplete="off" value={amount} disabled={!!busy}
            onChange={(e) => { if (/^\d{0,5}(\.\d{0,2})?$/.test(e.target.value)) setAmount(e.target.value) }}
            className="bg-transparent text-right outline-none placeholder:text-dim" placeholder="0" style={{ width: `${Math.max(1, amount.length)}ch` }} />
        </div>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2">
        {PRESETS.map((p) => (
          <button key={p} onClick={() => setAmount(String(p))} aria-pressed={amount === String(p)} disabled={!!busy}
            className={clsx('h-10 rounded-[12px] text-[15px] tabular-nums', amount === String(p) ? 'pill-on' : 'pill text-muted')}>${p}</button>
        ))}
      </div>

      {current ? (
        <dl className="mt-4 space-y-1.5 px-1 text-[15px]">
          <Row label="Pays if it wins" strong>{usd(current.built.payoutUsd ?? current.built.contracts)}</Row>
          <Row label="Contracts">{current.built.contracts === null ? '-' : count(current.built.contracts)}</Row>
          <Row label="Order cost">{usd(current.built.costUsd)}</Row>
          <Row label="Fees, estimated">{usd(current.built.feeUsd)}</Row>
          {current.built.limitUsd !== null && <Row label="Highest fill price">{cents(current.built.limitUsd)}</Row>}
        </dl>
      ) : (
        <p className="mt-4 flex items-baseline justify-between gap-3 px-1 text-[15px]">
          <span className="text-second">Pays if it wins, about</span>
          <span className="text-[20px] font-medium text-up tabular-nums">{valid && price ? usd(stake / price) : '-'}</span>
        </p>
      )}

      {error && <p role="alert" className="mt-3 text-[13px] text-down">{error}</p>}
      <button onClick={() => void submit()} disabled={!!busy || closed || !valid}
        className="pill-accent mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-[14px] text-[16px] font-medium disabled:opacity-50">
        {busy && <Spinner />}{busy ? BUSY_LABEL[busy] : cta}
      </button>
      <p className="mt-2.5 text-center text-[12px] text-dim">
        {!valid && amount !== '' ? `The smallest order is $${JUP_MIN_USD}. ` : `$${JUP_MIN_USD} minimum, paid in USDC. `}
        Jupiter fills it on Polymarket after you sign, so the price can move first.
      </p>
    </Sheet>
  )
}

/** Sell every contract of a Polymarket position, through Jupiter. */
export function JupSellSheet({ position: p, onClose }: { position: UnifiedPosition; onClose: () => void }) {
  const { wallet } = useLive()
  const [review, setReview] = useState<{ built: BuiltOrder; at: number } | null>(null)
  const [busy, setBusy] = useState<Busy>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<Done | null>(null)

  async function submit() {
    setError(null)
    if (!wallet) return
    try {
      if (!review || Date.now() - review.at > FRESH_MS) {
        setBusy('build')
        const stale = !!review
        setReview({ built: await buildSell(wallet.account.address, p.id), at: Date.now() })
        if (stale) setError('Prices refreshed. Check them and confirm again.')
        return
      }
      setBusy('sign')
      const r = await place(wallet, review.built, () => setBusy('send'))
      setDone({ ...r, shows: (s) => { const q = s?.positions[p.id]; return !q || q.status !== 'open' || q.contracts < p.contracts - 1e-6 } })
    } catch (e) {
      setError(friendlyJup(e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  if (done) return <Finished done={done} onClose={onClose} title={p.marketTitle} sell lead={`Selling ${count(p.contracts)} ${p.side === 'yes' ? 'Yes' : 'No'} on`} />
  const b = review?.built
  const get = b ? saleEstimate(b, p) : null
  return (
    <Sheet label={`Sell ${p.marketTitle}`} onClose={onClose} locked={!!busy}>
      <Head title={p.marketTitle} onClose={onClose} busy={!!busy} />
      <p className="mt-1 text-[15px] text-muted tabular-nums">
        {p.side === 'yes' ? 'Yes' : 'No'}, {count(p.contracts)} contracts{p.valueUsd !== null && `, worth ${usd(p.valueUsd)} now`}
      </p>
      {b && (
        <dl className="mt-4 space-y-1.5 px-1 text-[15px]">
          <Row label="You get, about" strong>{usd(get?.about ?? null)}</Row>
          {get?.atLeast !== null && <Row label="At the least">{usd(get!.atLeast)}</Row>}
          <Row label="Contracts sold">{b.contracts === null ? '-' : count(b.contracts)}</Row>
          <Row label="Fees, estimated">{usd(b.feeUsd)}</Row>
          {b.limitUsd !== null && <Row label="Lowest fill price">{cents(b.limitUsd)}</Row>}
        </dl>
      )}
      {error && <p role="alert" className="mt-3 text-[13px] text-down">{error}</p>}
      <button onClick={() => void submit()} disabled={!!busy || !wallet}
        className="pill-accent mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-[14px] text-[16px] font-medium disabled:opacity-50">
        {busy && <Spinner />}{busy ? BUSY_LABEL[busy] : b ? `Sell all ${count(b.contracts ?? p.contracts)}` : 'Review sale'}
      </button>
      <p className="mt-2.5 text-center text-[12px] text-dim">Sells the whole position, after fees. Jupiter fills it on Polymarket after you sign, at the best price there and never below the lowest fill price.</p>
    </Sheet>
  )
}

function Head({ title, onClose, busy }: { title: string; onClose: () => void; busy: boolean }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="flex items-center gap-1.5 text-[13px] text-muted"><VenueIcon venue="polymarket" size={16} /> Polymarket, through Jupiter</p>
        <h2 className="mt-0.5 text-[24px] font-medium leading-tight tracking-tight">{title}</h2>
      </div>
      <button onClick={onClose} disabled={busy} aria-label="Close" className="pill -mr-1 flex size-9 shrink-0 items-center justify-center rounded-[10px] text-muted">
        <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </div>
  )
}

/**
 * After sending: the order is Jupiter's now, and its keepers fill it on
 * Polymarket. Filled as soon as Jupiter says so or the wallet's positions show it.
 */
function Finished({ done, onClose, title, lead, sell }: { done: Done; onClose: () => void; title: string; lead: string; sell: boolean }) {
  const { state } = useLive()
  const [fill, setFill] = useState<Fill>('waiting')

  useEffect(() => {
    if ((fill === 'waiting' || fill === 'unknown') && done.shows(state)) setFill('filled')
  }, [state, fill, done])

  useEffect(() => {
    const order = done.orderPubkey
    if (fill !== 'waiting' || !order) return
    let off = false
    let t: ReturnType<typeof setTimeout>
    const start = Date.now()
    const tick = async () => {
      const f = await fillOf(order)
      if (off) return
      if (f) setFill(f)
      else if (Date.now() - start > 90_000) setFill('unknown')
      else t = setTimeout(tick, 2_000)
    }
    t = setTimeout(tick, 1_000)
    return () => { off = true; clearTimeout(t) }
  }, [fill, done.orderPubkey])

  const head = { waiting: 'Sent, filling now', filled: sell ? 'Sold' : 'Filled', failed: 'Jupiter couldn’t fill it', unknown: 'Not confirmed yet' }[fill]
  const note = {
    waiting: 'Jupiter is filling it on Polymarket, usually within seconds. You can close this, the order carries on.',
    filled: sell ? 'The proceeds go to your wallet.' : 'It’s in your bets.',
    failed: 'Check your bets before trying again.',
    unknown: 'Jupiter hasn’t confirmed the fill yet. Check your bets in a minute.',
  }[fill]
  return (
    <Sheet label={head} onClose={onClose}>
      <p className="text-[15px] text-muted">{lead}</p>
      <h2 className="text-[28px] font-medium leading-tight tracking-tight">{title}</h2>
      <p role="status" className={clsx('mt-4 flex items-center gap-2 text-[20px] font-medium', fill === 'filled' && 'text-up', fill === 'failed' && 'text-down')}>
        {fill === 'waiting' && <Spinner />}{head}
      </p>
      <p className="mt-1 text-[13px] text-muted">{note}</p>
      {done.signature && (
        <a className="mt-2 inline-block text-[13px] text-accent hover:underline" target="_blank" rel="noopener noreferrer" href={`https://solscan.io/tx/${done.signature}`}>View transaction</a>
      )}
      <button onClick={onClose} className="pill mt-5 h-12 w-full rounded-[14px] text-[15px] font-medium">Done</button>
    </Sheet>
  )
}

function Row({ label, strong, children }: { label: string; strong?: boolean; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-second">{label}</dt>
      <dd className={clsx('tabular-nums', strong ? 'text-[20px] font-medium text-up' : 'font-medium')}>{children}</dd>
    </div>
  )
}
