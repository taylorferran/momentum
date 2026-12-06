'use client'

// Lock profit (docs/contracts.md §7): the bets this wallet holds on World,
// Polymarket and Kalshi, netted for one result, and the perps trade that pays
// the same whichever way the game goes. The bets stay where they are.

import clsx from 'clsx'
import { useMemo, useState } from 'react'
import { VENUE_LABEL } from '@/lib/model/types'
import { exposure, lock, outcomes } from '@/lib/model/hedge'
import { money } from '@/lib/sim/exchange'
import { useGame } from '../screens/data'
import { VenueIcon } from '../ui'
import { useExchange } from './exchange'
import { usePicked } from './parts'

export function LockProfit() {
  const d = useGame()
  const x = useExchange()
  const feed = usePicked()
  const [share, setShare] = useState(100)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Lock profit hedges one result; the picked feed is always one (the share is Swing's).
  const result = feed.result === 'share' ? 'home' : feed.result
  const e = useMemo(() => exposure(d.game, result, d.positions, d.state.markets), [d.game, result, d.positions, d.state.markets])
  const book = x.book(feed.result, Math.abs(e.net))
  const price = e.net > 0 ? book.bids[0]?.price : book.asks[0]?.price
  const l = price === undefined ? null : lock(e, price, share / 100)
  const now = outcomes(e, null)
  const then = outcomes(e, l)
  const locked = x.acct.isolated.filter((i) => i.result === feed.result && i.label === 'Lock profit')

  return (
    <section aria-label="Lock profit" className="puff rounded-[24px] p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[20px] font-medium tracking-tight">Lock profit on {feed.label.toLowerCase()}</h2>
          <p className="text-[14px] text-muted">Your bets on other venues stay put. A covered hedge here makes full time pay the same either way.</p>
        </div>
      </div>

      {!e.counted.length ? (
        <p className="mt-4 text-[14px] text-second">
          {x.wallet || d.state.meta.wallet ? `No winner bets on ${feed.label.toLowerCase()} in this wallet on World, Polymarket or Kalshi.` : 'Add a wallet to see bets you can lock.'}
        </p>
      ) : (
        <>
          <ul className="mt-4 space-y-1.5 text-[14px]">
            {e.counted.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2"><VenueIcon venue={p.venue} size={18} /><span className="truncate">{p.marketTitle}</span><span className="text-muted">{p.side === 'yes' ? 'Yes' : 'No'}</span></span>
                <span className="shrink-0 tabular-nums text-second">{p.contracts.toLocaleString()} · paid {money(p.costUsd ?? 0)}</span>
              </li>
            ))}
          </ul>
          {e.left.length > 0 && <p className="mt-2 text-[12px] text-muted">Not counted: {e.left.map((y) => `${VENUE_LABEL[y.p.venue]} ${y.p.marketTitle} (${y.why.toLowerCase()})`).join('; ')}.</p>}

          <div className="mt-4 grid grid-cols-2 gap-3">
            <div className="rounded-[14px] bg-tint/[0.04] p-3">
              <p className="text-[12px] text-muted">Today, if {feed.short} {feed.result === 'draw' ? 'happens' : 'win'}</p>
              <p className={clsx('text-[20px] font-medium tabular-nums', now.ifWin >= 0 ? 'text-up' : 'text-down')}>{money(now.ifWin, true)}</p>
            </div>
            <div className="rounded-[14px] bg-tint/[0.04] p-3">
              <p className="text-[12px] text-muted">Today, if not</p>
              <p className={clsx('text-[20px] font-medium tabular-nums', now.ifLose >= 0 ? 'text-up' : 'text-down')}>{money(now.ifLose, true)}</p>
            </div>
          </div>

          {Math.abs(e.net) < 0.01 ? <p className="mt-4 text-[14px] text-second">Already level: these bets pay the same either way.</p> : (
            <>
              <div className="mt-4">
                <div className="flex justify-between text-[13px]"><span className="text-muted">Hedge</span><span className="tabular-nums">{share}% · {l ? `${l.side} ${l.size.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${feed.short} at ${((l.price) * 100).toFixed(1)}¢` : '-'}</span></div>
                <input type="range" min={0} max={100} step={5} value={share} onChange={(ev) => setShare(Number(ev.target.value))} aria-label="Share of exposure to hedge" className="mt-1 w-full accent-accent" />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <div className="rounded-[14px] bg-accent/[0.06] p-3">
                  <p className="text-[12px] text-muted">After, if {feed.short} {feed.result === 'draw' ? 'happens' : 'win'}</p>
                  <p className={clsx('text-[20px] font-medium tabular-nums', then.ifWin >= 0 ? 'text-up' : 'text-down')}>{money(then.ifWin, true)}</p>
                </div>
                <div className="rounded-[14px] bg-accent/[0.06] p-3">
                  <p className="text-[12px] text-muted">After, if not</p>
                  <p className={clsx('text-[20px] font-medium tabular-nums', then.ifLose >= 0 ? 'text-up' : 'text-down')}>{money(then.ifLose, true)}</p>
                </div>
              </div>
              {l && (
                <p className="mt-3 text-[12px] leading-snug text-muted">
                  Ties up {money(l.collateral)} in a covered isolated account until full time; it can’t be liquidated. Fees {money(l.fees)}.
                  Winnings arrive in two places: the venue pays your bet, Momentum Markets pays the hedge.
                  {feed.status === 'halted' && ' The Feed is halted right now, so this waits for a Live price.'}
                </p>
              )}
              {error && <p role="alert" className="mt-3 text-[14px] text-down">{error}</p>}
              <button disabled={!l || busy || feed.status !== 'live'}
                onClick={async () => {
                  if (!l) return
                  setBusy(true); setError(null)
                  const r = await x.act(`lock ${feed.result} ${l.side} ${l.size}`, l.collateral + l.fees, { kind: 'lock', result: feed.result, side: l.side, size: l.size, label: 'Lock profit' })
                  setBusy(false)
                  if (!r.ok) setError(r.message)
                }}
                className="pill-accent mt-4 h-13 w-full rounded-[14px] py-3.5 text-[16px] font-semibold disabled:opacity-50">
                {busy ? 'Signing' : l ? `Lock ${money(Math.min(then.ifWin, then.ifLose), true)} either way` : 'Lock'}
              </button>
            </>
          )}
          {locked.length > 0 && <p className="mt-3 text-[13px] text-up">{locked.length} lock{locked.length > 1 ? 's' : ''} held on {feed.short}, covered. See Positions.</p>}
        </>
      )}
    </section>
  )
}
