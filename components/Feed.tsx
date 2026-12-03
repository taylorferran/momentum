'use client'

import clsx from 'clsx'
import { useMemo, useState } from 'react'
import type { FeedEvent, UnifiedPosition } from '@/lib/model/types'
import { affects, holdings } from '@/lib/model/affects'
import { cents, usd, compact } from '@/lib/model/format'
import { Chip, ChipRow } from './kit'
import { SourceIcon } from './ui'

type Filter = 'all' | 'mine' | 'game' | 'prices' | 'news' | 'trades'
const FILTERS: { id: Filter; label: string; kinds: FeedEvent['kind'][] | null }[] = [
  { id: 'all', label: 'All', kinds: null },
  { id: 'mine', label: 'Affects you', kinds: null },
  { id: 'game', label: 'Game', kinds: ['score', 'play', 'status', 'word'] },
  { id: 'prices', label: 'Price moves', kinds: ['move'] },
  { id: 'news', label: 'News and injuries', kinds: ['news', 'injury'] },
  { id: 'trades', label: 'Trades', kinds: ['trade'] },
]
const FIRST = 14

export function Feed({ events, positions }: { events: FeedEvent[]; positions: UnifiedPosition[] }) {
  const [filter, setFilter] = useState<Filter>('all')
  const [more, setMore] = useState(1)
  const held = useMemo(() => holdings(positions), [positions])
  const sorted = useMemo(() => [...events].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)), [events])
  const tabs = FILTERS.filter((f) => f.id === 'all' || (f.id === 'mine' ? held.any : sorted.some((e) => f.kinds!.includes(e.kind))))
  const on = tabs.some((t) => t.id === filter) ? filter : 'all'
  const kinds = FILTERS.find((f) => f.id === on)!.kinds
  const list = sorted.filter((e) => (on === 'mine' ? affects(e, held) : !kinds || kinds.includes(e.kind)))

  if (!events.length) return <p className="py-8 text-sm text-muted">Nothing has happened on this game yet. Scores, plays, price moves, trades and news appear here.</p>
  return (
    <div>
      <ChipRow label="Filter the feed" className="pb-3">
        {tabs.map((f) => <Chip key={f.id} on={on === f.id} onClick={() => { setFilter(f.id); setMore(1) }}>{f.label}</Chip>)}
      </ChipRow>
      {!list.length && <p className="py-6 text-sm text-muted">Nothing yet that touches what you hold.</p>}
      <ol className="relative space-y-1 before:absolute before:bottom-6 before:left-[17px] before:top-6 before:w-px before:bg-tint/[0.06]">
        {list.slice(0, FIRST * more).map((e) => <li key={e.id} className="animate-line-in"><Entry e={e} mine={affects(e, held)} /></li>)}
      </ol>
      {list.length > FIRST * more && (
        <button onClick={() => setMore(more + 2)} className="pill mt-3 h-10 rounded-[12px] px-5 text-xs font-medium text-second">Show more</button>
      )}
    </div>
  )
}

const time = (iso: string) => {
  const d = new Date(iso)
  const t = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${t}`
}

function Entry({ e, mine }: { e: FeedEvent; mine: boolean }) {
  const body = (
    <div className={clsx('flex gap-3.5 rounded-[14px] py-2.5')}>
      <span className="relative z-10 h-fit rounded-[30%] ring-4 ring-surface"><SourceIcon source={e.source} kind={e.kind} size={36} /></span>
      <div className="min-w-0 flex-1">
        <p className={clsx('text-[15px] leading-snug', e.kind === 'score' || e.kind === 'word' || e.kind === 'move' ? 'font-medium text-ink' : 'font-medium text-second')}>{e.title}</p>
        <p className="mt-0.5 text-xs text-muted tabular-nums" suppressHydrationWarning>
          {[e.clock, time(e.at), e.detail].filter(Boolean).join(', ')}
          {mine && <span className="ml-2 rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">{e.marketIds ? 'You hold this' : 'Affects you'}</span>}
        </p>
      </div>
      {e.kind === 'move' && e.from !== undefined && e.to !== undefined && (
        <span className="h-fit shrink-0 rounded-full bg-tint/[0.06] px-2.5 py-1 text-[13px] font-medium tabular-nums">
          {e.to > e.from ? '+' : '-'}{Math.round(Math.abs(e.to - e.from) * 100)}¢
        </span>
      )}
      {e.kind === 'trade' && e.amount !== undefined && (
        <span className="shrink-0 text-right">
          <span className="block text-sm font-medium tabular-nums">{e.tokens ? `${compact(e.amount)} tokens` : usd(e.amount)}</span>
          {e.to !== undefined && <span className="block text-xs text-muted tabular-nums">Yes {cents(e.to)}</span>}
        </span>
      )}
      {(e.kind === 'score' || e.kind === 'status') && e.score && <span className="shrink-0 text-sm font-medium tabular-nums">{e.score[0]}-{e.score[1]}</span>}
    </div>
  )
  return e.url && e.kind === 'news'
    ? <a href={e.url} target="_blank" rel="noopener noreferrer" className="-mx-2 block rounded-[14px] px-2 hover:bg-tint/[0.04]">{body}</a>
    : body
}
