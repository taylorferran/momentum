'use client'

import clsx from 'clsx'
import { useMemo, useState } from 'react'
import type { Game, Market, MentionedProduct, UnifiedPosition, Venue } from '@/lib/model/types'
import { VENUES, VENUE_LABEL } from '@/lib/model/types'
import { ago, cents, compact, displayWord } from '@/lib/model/format'
import { useLive } from '@/lib/client/live'
import type { Point } from '@/lib/model/series'
import { movers } from '@/lib/model/affects'
import { Sparkline } from './screens/charts'
import { Chip, ChipRow } from './kit'
import { OutLink, VenueIcon, VenueTag, Tick } from './ui'

const KIND_ORDER = { word: 0, winner: 1, spread: 2, total: 3, prop: 4 } as const
const FIRST = 6

export const PRODUCT_LABEL: Record<MentionedProduct, string> = {
  yesno: 'Yes or No', most: 'Most said', 'free-yesno': 'Free play', 'free-most': 'Free play, most said',
}
const PRODUCTS: readonly MentionedProduct[] = ['yesno', 'most', 'free-yesno', 'free-most']
const SOURCE: Partial<Record<Venue, string>> = { mentioned: 'mentioned', world: 'world', polymarket: 'polymarket', kalshi: 'kalshi' }

export function Discover({ game, markets, positions, onTrade }: {
  game: Game; markets: Market[]; positions: UnifiedPosition[]; onTrade: (marketId: string, side: 'yes' | 'no') => void
}) {
  const { state } = useLive()
  const live = state?.meta.mode === 'live'
  const [only, setOnly] = useState<Venue | null>(null)
  const by = useMemo(() => {
    const held = new Set(positions.map((p) => p.marketId))
    const open = markets.filter((m) => !held.has(m.id) && m.status !== 'resolved')
    const sort = (a: Market, b: Market) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
      || (b.volume ?? b.openInterest ?? 0) - (a.volume ?? a.openInterest ?? 0)
      || a.title.localeCompare(b.title, undefined, { numeric: true })
    return new Map(VENUES.map((v) => [v, open.filter((m) => m.venue === v).sort(sort)]))
  }, [markets, positions])
  const venues = state?.meta.venues ?? VENUES
  const shown = venues.filter((v) => by.get(v)!.length > 0 || game.venues?.includes(v))

  if (!shown.length) return <p className="py-8 text-sm text-muted">No other markets on this game right now.</p>
  return (
    <div>
      {shown.length > 1 && (
        <ChipRow label="Filter by source" className="pb-4">
          <Chip on={only === null} onClick={() => setOnly(null)}>All</Chip>
          {shown.map((v) => (
            <Chip key={v} on={only === v} onClick={() => setOnly(only === v ? null : v)}>
              <VenueIcon venue={v} size={18} /> {VENUE_LABEL[v]} <span className="opacity-60 tabular-nums">{by.get(v)!.length}</span>
            </Chip>
          ))}
        </ChipRow>
      )}
      <div className="space-y-4">
        {shown.filter((v) => !only || v === only).map((v) => {
          const source = state?.meta.sources.find((s) => s.id === SOURCE[v])
          const list = by.get(v)!
          return (
            <section key={v} aria-label={VENUE_LABEL[v]} className="flat rounded-[20px] p-4 md:p-5">
              <VenueTag venue={v} />
              {source?.state === 'error' && <p className="py-2.5 text-xs text-muted">{VENUE_LABEL[v]} isn’t answering right now, so this may be out of date.</p>}
              {!list.length && source?.state !== 'error' && <p className="py-3 text-sm text-muted">{v === 'world' ? 'Reading World’s markets from Solana.' : 'Nothing open right now.'}</p>}
              {v === 'mentioned' ? <Mentioned list={list} onTrade={onTrade} />
                : v === 'world' ? <World list={list} />
                : <Rows list={list} render={(m) => (v === 'polymarket' && live ? <PolymarketRow m={m} onTrade={onTrade} /> : <OutsideRow m={m} />)} />}
            </section>
          )
        })}
      </div>
    </div>
  )
}

function Rows({ list, render }: { list: Market[]; render: (m: Market) => React.ReactNode }) {
  const [all, setAll] = useState(false)
  return (
    <>
      <ul className="divide-y divide-line">{(all ? list : list.slice(0, FIRST)).map((m) => <li key={m.id}>{render(m)}</li>)}</ul>
      {list.length > FIRST && (
        <button onClick={() => setAll(!all)} className="pill mt-2 h-10 rounded-[12px] px-5 text-xs font-medium text-second">
          {all ? 'Show fewer' : `Show ${list.length - FIRST} more`}
        </button>
      )}
    </>
  )
}

function Mentioned({ list, onTrade }: { list: Market[]; onTrade: (id: string, side: 'yes' | 'no') => void }) {
  return (
    <div className="space-y-4">
      {PRODUCTS.map((p) => {
        const rows = list.filter((m) => (m.product ?? 'yesno') === p)
        if (!rows.length) return null
        return (
          <div key={p}>
            <h3 className="pt-3 text-xs font-medium text-muted">
              {PRODUCT_LABEL[p]}{p === 'yesno' && rows.every((m) => m.status !== 'open') && ', trading has closed'}
            </h3>
            <Rows list={rows} render={(m) => (p === 'yesno' ? <WordRow m={m} onTrade={onTrade} /> : <MentionedLinkRow m={m} />)} />
          </div>
        )
      })}
    </div>
  )
}

function World({ list }: { list: Market[] }) {
  const game = list.filter((m) => !m.byTeam)
  const team = list.filter((m) => m.byTeam)
  return (
    <>
      {game.length > 0 && <Rows list={game} render={(m) => <OutsideRow m={m} />} />}
      {team.length > 0 && (
        <div className={clsx(game.length > 0 && 'mt-4')}>
          <h3 className="pt-3 text-xs font-medium text-muted">By team</h3>
          <p className="mt-1 text-xs text-muted">World’s tokens name the team but not the game. These were listed in the days before this one, so check on World before trading.</p>
          <Rows list={team} render={(m) => <OutsideRow m={m} />} />
        </div>
      )}
    </>
  )
}

function WordRow({ m, onTrade }: { m: Market; onTrade: (id: string, side: 'yes' | 'no') => void }) {
  const open = m.status === 'open' && !!m.amm
  return (
    <div className="flex items-center gap-3 py-2.5">
      <VenueIcon venue={m.venue} label />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-medium">{displayWord(m.title)}</p>
        <p className="text-xs text-muted">
          {m.status === 'locked' ? 'Already said' : m.status === 'closed' ? 'Trading closed' : m.volume !== null ? `$${compact(m.volume)} traded` : 'Will it be said?'}
        </p>
      </div>
      {(['yes', 'no'] as const).map((side) => (
        <button key={side} disabled={!open} onClick={() => onTrade(m.id, side)}
          aria-label={`Buy ${side === 'yes' ? 'Yes' : 'No'} on ${displayWord(m.title)}`}
          className={clsx('h-10 w-[76px] rounded-[12px] text-sm font-medium tabular-nums sm:w-[88px]',
            open ? side === 'yes' ? 'pill-yes' : 'pill-no' : 'bg-black/[0.04] text-dim')}>
          {side === 'yes' ? 'Yes' : 'No'} <Tick k={cents(side === 'yes' ? m.yesPrice : m.noPrice)}>{cents(side === 'yes' ? m.yesPrice : m.noPrice)}</Tick>
        </button>
      ))}
    </div>
  )
}

/** A Polymarket row, bought here through Jupiter. */
function PolymarketRow({ m, onTrade }: { m: Market; onTrade: (id: string, side: 'yes' | 'no') => void }) {
  const open = m.status === 'open'
  return (
    <div className="flex items-center gap-3 py-2.5">
      <VenueIcon venue={m.venue} label />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-medium">{m.title}</p>
        <p className="truncate text-xs text-muted">{m.volume !== null ? `$${compact(m.volume)} volume` : 'No volume yet'}{!open && ', trading closed'}</p>
      </div>
      {(['yes', 'no'] as const).map((side) => {
        const price = side === 'yes' ? m.yesPrice : m.noPrice
        const can = open && price !== null
        return (
          <button key={side} disabled={!can} onClick={() => onTrade(m.id, side)}
            aria-label={`Buy ${side === 'yes' ? 'Yes' : 'No'} on ${m.title}`}
            className={clsx('h-10 w-[76px] shrink-0 rounded-[12px] text-sm font-medium tabular-nums sm:w-[88px]',
              can ? side === 'yes' ? 'pill-yes' : 'pill-no' : 'bg-black/[0.04] text-dim')}>
            {side === 'yes' ? 'Yes' : 'No'} <Tick k={cents(price)}>{cents(price)}</Tick>
          </button>
        )
      })}
    </div>
  )
}

/** A word from a Mentioned product this screen shows but doesn't trade. */
function MentionedLinkRow({ m }: { m: Market }) {
  const most = m.product === 'most' || m.product === 'free-most'
  return (
    <div className="flex items-center gap-3 py-2.5">
      <VenueIcon venue={m.venue} label />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-medium">{displayWord(m.title)}</p>
        <p className="text-xs text-muted">
          {most ? 'Share of picks' : 'Chance of being said'}{m.product === 'most' && m.volume !== null ? `, $${compact(m.volume)} picked` : ''}
        </p>
      </div>
      <Tick k={cents(m.yesPrice)} className="px-1 text-lg font-medium tabular-nums">{m.yesPrice === null ? '-' : `${Math.round(m.yesPrice * 100)}%`}</Tick>
      <OutLink url={m.url} label={m.status === 'open' ? (most ? 'Pick' : 'Play') : 'Open'} />
    </div>
  )
}

function OutsideRow({ m }: { m: Market }) {
  const last = m.priceBasis === 'last-trade'
  const detail = [
    m.volume !== null ? `${compact(m.volume)} volume` : m.openInterest ? `$${compact(m.openInterest)} in play` : last ? 'No trades yet' : 'No volume yet',
    last && m.pricedAt ? `last trade ${ago(m.pricedAt)}` : null,
    m.matched ? `matched by ${m.matched}` : null,
    m.byTeam && m.listedAt ? `listed ${new Date(m.listedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : null,
  ].filter(Boolean).join(', ')
  return (
    <div className="flex items-center gap-3 py-2.5">
      <VenueIcon venue={m.venue} label />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-medium">{m.title}</p>
        <p className="truncate text-xs text-muted" suppressHydrationWarning>{detail}</p>
      </div>
      <Change m={m} />
      {m.yesPrice !== null && <Tick k={cents(m.yesPrice)} className="px-1 text-lg font-medium tabular-nums">{cents(m.yesPrice)}</Tick>}
      <OutLink url={m.url} label={m.venue === 'polymarket' ? 'Jupiter' : VENUE_LABEL[m.venue]} />
    </div>
  )
}

/** The change in a price, next to the price. */
function Change({ m }: { m: Market }) {
  if (!m.base || m.yesPrice === null || m.status === 'resolved' || m.thin) return null
  const d = Math.round((m.yesPrice - m.base.price) * 100)
  if (!d) return null
  return <span className="text-xs text-muted tabular-nums">{d > 0 ? '+' : '-'}{Math.abs(d)}¢</span>
}

const since = (m: Market, g: Game) => {
  const at = Date.parse(m.base!.at)
  if (Math.abs(at - Date.parse(g.startsAt)) < 60_000) return 'since the start'
  return `since ${new Date(at).toLocaleString(undefined, Date.now() - at > 20 * 3600_000 ? { weekday: 'short', hour: 'numeric', minute: '2-digit' } : { hour: 'numeric', minute: '2-digit' })}`
}

export function Movers({ game, markets, lines }: { game: Game; markets: Market[]; lines: ReadonlyMap<string, Point[]> }) {
  const list = useMemo(() => movers(markets).slice(0, 6), [markets])
  if (!list.length) return null
  return (
    <section className="mb-5" aria-label="Biggest moves">
      <h3 className="text-[15px] font-medium text-second">Biggest moves</h3>
      <ul className="scrollbar-hide -mx-4 mt-2 flex gap-2.5 overflow-x-auto px-4 py-1">
        {list.map(({ market: m, change }) => (
          <li key={m.id} className="flat w-52 shrink-0 rounded-[20px] p-4">
            <p className="flex items-center gap-2 text-sm font-medium"><VenueIcon venue={m.venue} label /><span className="truncate">{m.kind === 'word' ? displayWord(m.title) : m.title}</span></p>
            <div className="mt-3 flex items-end justify-between gap-2">
              <p><Tick k={cents(m.yesPrice)} className="text-[24px] font-medium tabular-nums">{cents(m.yesPrice)}</Tick><span className="block text-xs text-muted tabular-nums" suppressHydrationWarning>{change > 0 ? '+' : '-'}{Math.round(Math.abs(change) * 100)}¢ {since(m, game)}</span></p>
              <Sparkline pts={lines.get(m.id) ?? []} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
