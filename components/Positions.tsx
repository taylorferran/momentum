'use client'

import clsx from 'clsx'
import { useState } from 'react'
import type { UnifiedPosition, Venue } from '@/lib/model/types'
import { VENUES, VENUE_LABEL } from '@/lib/model/types'
import { exposure } from '@/lib/model/exposure'
import { cents, count, pct, usd } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import { Pnl, Side, Tick, VenueIcon, VenueTag } from './ui'
import { PRODUCT_LABEL } from './Discover'
import { JupSellSheet } from './JupTrade'

export function Positions({ positions }: { positions: UnifiedPosition[] }) {
  const { state } = useLive()
  if (!positions.length) {
    const none = state?.meta.walletKind === 'none'
    return (
      <p className="py-8 text-sm text-muted">
        {none ? 'Connect a wallet, or view any address, to see positions here.' : 'No positions on this game. Markets lists everything on it.'}
      </p>
    )
  }
  return (
    <div className="space-y-4">
      {(state?.meta.venues ?? VENUES).map((v) => <VenueGroup key={v} venue={v} positions={positions.filter((p) => p.venue === v)} />)}
    </div>
  )
}

function VenueGroup({ venue, positions }: { venue: Venue; positions: UnifiedPosition[] }) {
  const { state } = useLive()
  // A source that is down or off is said out loud: an empty list would read as "no positions".
  const sourceIds = venue === 'mentioned' ? ['pos-mentioned', 'pos-mentioned-other'] : venue === 'world' ? ['pos-world'] : venue === 'kalshi' ? [] : ['pos-jupiter']
  const missing = state?.meta.sources.find((s) => sourceIds.includes(s.id) && (s.state === 'error' || s.state === 'off'))
  if (!positions.length && !missing) return null
  const e = exposure(positions)
  return (
    <section className="flat rounded-[20px] p-4 md:p-5">
      <div className="flex items-center justify-between">
        <VenueTag venue={venue} />
        {positions.length > 0 && <Pnl value={e.pnlUsd} className="text-sm font-medium" />}
      </div>
      {missing && (
        <p className="py-2.5 text-xs text-muted">
          {missing.state === 'off' ? `${VENUE_LABEL[venue]} positions are not connected.` : `${VENUE_LABEL[venue]} isn’t answering right now, so this may be out of date.`}
        </p>
      )}
      <ul className="divide-y divide-line">
        {positions.map((p) => <li key={p.id}><PositionRow p={p} bare /></li>)}
      </ul>
    </section>
  )
}

/** Position sources that are down or off, said out loud. */
export function MissingSources() {
  const { state } = useLive()
  const list = state?.meta.sources.filter((s) => s.id.startsWith('pos-') && s.state === 'error') ?? []
  if (!list.length) return null
  return <p className="text-xs text-muted">{list.map((s) => s.label).join(' and ')} can’t be read right now, so this may be missing some.</p>
}

const STATUS: Partial<Record<UnifiedPosition['status'], string>> = { locked: 'Locked', claimable: 'Won', settled: 'Settled' }

export function PositionRow({ p, bare }: { p: UnifiedPosition; bare?: boolean }) {
  const { state, wallet } = useLive()
  const [selling, setSelling] = useState(false)
  // Sold here only by the wallet that holds it, and only for real.
  const sellable = p.venue === 'polymarket' && p.status === 'open' && state?.meta.mode === 'live'
    && !!wallet && wallet.account.address === state.meta.wallet
  const lost = p.status === 'settled' && p.valueUsd === 0
  const tag = lost ? 'Lost' : STATUS[p.status]
  const ret = p.costUsd && p.pnlUsd !== null ? p.pnlUsd / p.costUsd : null
  return (
    <div className="flex items-center gap-3 py-3">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2">
          <VenueIcon venue={p.venue} size={20} label />
          <span className="truncate text-[15px] font-medium md:text-[17px]">{p.marketTitle}</span>
          {tag && (
            <span className={clsx('shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase',
              p.status === 'claimable' || p.status === 'locked' ? 'bg-accent/10 text-accent' : 'bg-black/[0.05] text-muted')}>{tag}</span>
          )}
        </p>
        <p className="mt-0.5 text-xs text-muted tabular-nums">
          {p.product === 'most' || p.product === 'free-most'
            ? `${count(p.contracts)} ${p.tokens ? 'tokens' : p.contracts === 1 ? 'pick' : 'picks'}`
            : <><Side side={p.side} />{` ${count(p.contracts)}${p.avgPriceUsd === null ? '' : ` at ${cents(p.avgPriceUsd)}`}`}</>}
          {p.markPriceUsd !== null && <>, {p.priceBasis === 'last-trade' ? 'last trade' : 'now'} <Tick k={p.markPriceUsd} className="px-0.5 font-medium text-second">{cents(p.markPriceUsd)}</Tick></>}
          {p.product && p.product !== 'yesno' && `, ${PRODUCT_LABEL[p.product]}`}
        </p>
        {((!bare && p.subtitle) || p.note) && <p className="mt-0.5 truncate text-xs text-muted">{[bare ? null : p.subtitle, p.note].filter(Boolean).join('. ')}</p>}
      </div>
      <div className="shrink-0 text-right">
        <Tick k={p.valueUsd === null ? null : Math.round(p.valueUsd * 100)} className="px-1 text-lg font-medium tabular-nums">{usd(p.valueUsd)}</Tick>
        <p className="mt-0.5 px-1 text-xs">
          {p.pnlUsd === null
            ? <span className="text-muted">{p.tokens ? 'Free play' : p.costUsd === null ? 'Cost unknown' : 'No price yet'}</span>
            : <><Pnl value={p.pnlUsd} className="font-medium" /> <span className="text-muted tabular-nums">{pct(ret)}</span></>}
        </p>
      </div>
      {sellable ? (
        <button onClick={() => setSelling(true)} aria-label={`Sell ${p.marketTitle}`}
          className="pill flex h-9 shrink-0 items-center rounded-[10px] px-3.5 text-[13px] font-medium text-second max-sm:px-3">Sell</button>
      ) : p.url && (
        <a href={p.url} target="_blank" rel="noopener noreferrer" aria-label={`${p.status === 'claimable' ? 'Collect' : 'Manage'} ${p.marketTitle} on ${VENUE_LABEL[p.venue]}`}
          className={clsx('flex h-9 shrink-0 items-center rounded-[10px] px-3.5 text-[13px] font-medium max-sm:px-3', p.status === 'claimable' ? 'pill-accent' : 'pill text-second')}>
          {p.status === 'claimable' ? 'Collect' : 'Open'}
          <svg viewBox="0 0 24 24" className="ml-1 size-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden><path d="M7 17 17 7M9 7h8v8" /></svg>
        </a>
      )}
      {selling && <JupSellSheet position={p} onClose={() => setSelling(false)} />}
    </div>
  )
}
