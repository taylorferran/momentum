'use client'

import clsx from 'clsx'
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { FeedEvent, Venue } from '@/lib/model/types'
import { VENUE_LABEL } from '@/lib/model/types'
import { usd } from '@/lib/model/format'
import { useFlash } from '@/lib/client/live'

const ICON: Partial<Record<Venue, { src: string; bg: string; pad: string }>> = {
  mentioned: { src: '/venues/mentioned.svg', bg: 'bg-black', pad: 'p-[18%]' },
  world: { src: '/venues/world.png', bg: 'bg-black', pad: '' },
  polymarket: { src: '/venues/polymarket.png', bg: 'bg-black', pad: '' },
  kalshi: { src: '/venues/kalshi.png', bg: 'bg-black', pad: '' },
}

/** The source's own mark. Decorative: always beside its name, or given a label. */
export function VenueIcon({ venue, size = 20, label }: { venue: Venue; size?: number; label?: boolean }) {
  const icon = ICON[venue]
  return (
    <span className={clsx('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[30%] ring-1 ring-tint/10', icon?.bg ?? 'bg-black')}
      style={{ width: size, height: size }} title={VENUE_LABEL[venue]}>
      {icon
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={icon.src} alt={label ? VENUE_LABEL[venue] : ''} width={size} height={size} className={clsx('size-full object-contain', icon.pad)} />
        : <span className="font-semibold text-white" style={{ fontSize: Math.round(size * 0.55) }} {...(label ? { role: 'img', 'aria-label': VENUE_LABEL[venue] } : { 'aria-hidden': true })}>{VENUE_LABEL[venue][0]}</span>}
    </span>
  )
}

const GLYPH: Record<'espn' | 'news' | 'book' | 'injury', { label: string; d: string }> = {
  espn: { label: 'ESPN', d: 'M6 3v18M6 4h12l-3 4 3 4H6' },
  news: { label: 'News', d: 'M4 5h13v14H6a2 2 0 0 1-2-2zM17 9h3v8a2 2 0 0 1-2 2M7 9h7M7 13h7' },
  book: { label: 'Sportsbook', d: 'M4 20V10M10 20V4M16 20v-7M21 20H3' },
  injury: { label: 'Injury', d: 'M12 5v14M5 12h14' },
}

/** A venue's mark, or a plain glyph for a source that isn't a market. */
export function SourceIcon({ source, kind, size = 24 }: { source: FeedEvent['source'] | 'book'; kind?: FeedEvent['kind']; size?: number }) {
  if (source !== 'espn' && source !== 'news' && source !== 'book') return <VenueIcon venue={source} size={size} label />
  const g = GLYPH[kind === 'injury' ? 'injury' : source]
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-[30%] bg-tint/[0.08] text-second" style={{ width: size, height: size }} title={g.label}>
      <svg viewBox="0 0 24 24" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={g.label}><path d={g.d} /></svg>
    </span>
  )
}

/** Heading for a source's group: mark, name, and how the data reaches us. */
export function VenueTag({ venue }: { venue: Venue }) {
  return (
    <span className="inline-flex items-center gap-2">
      <VenueIcon venue={venue} size={24} />
      <span className="text-[17px] font-medium">{VENUE_LABEL[venue]}</span>
      {venue === 'polymarket' && (
        <span className="inline-flex items-center gap-1 text-xs text-muted">
          via
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/venues/jupiter.svg" alt="" width={16} height={16} /> Jupiter
        </span>
      )}
    </span>
  )
}

/** Out to the source that takes the bet. */
export function OutLink({ url, label, wide }: { url: string | null; label: string; wide?: boolean }) {
  if (!url) return null
  return (
    <a href={url} target="_blank" rel="noopener noreferrer"
      className={clsx('pill flex shrink-0 items-center justify-center rounded-full text-[13px] font-medium', wide ? 'h-12 w-full text-[15px]' : 'h-9 px-3.5')}>
      {label}
      <svg viewBox="0 0 24 24" className="ml-1 size-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden><path d="M7 17 17 7M9 7h8v8" /></svg>
    </a>
  )
}

/** Up in green, down in red, level in grey. */
export function Pnl({ value, className }: { value: number | null; className?: string }) {
  return (
    <span className={clsx('tabular-nums', value === null || Math.abs(value) <= 0.004 ? 'text-muted' : value > 0 ? 'text-up' : 'text-down', className)}>
      {value === null ? '-' : usd(value, { sign: true })}
    </span>
  )
}

/** Briefly brightens when the value changes. */
export function Tick({ k, children, className }: { k: unknown; children: ReactNode; className?: string }) {
  const on = useFlash(k, 700)
  return <span className={clsx('rounded transition-colors duration-500', on && 'bg-accent/10', className)}>{children}</span>
}

export function Side({ side }: { side: 'yes' | 'no' }) {
  return <span className={clsx('font-medium', side === 'yes' ? 'text-yes' : 'text-no')}>{side === 'yes' ? 'Yes' : 'No'}</span>
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Bottom sheet on phones, centred dialog from `sm`. Traps focus, closes on Escape. */
export function Sheet({ label, onClose, locked, children }: {
  label: string; onClose: () => void; locked?: boolean; children: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const lockedRef = useRef(!!locked)
  lockedRef.current = !!locked

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    box.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !lockedRef.current) { e.stopPropagation(); closeRef.current() }
      if (e.key !== 'Tab' || !box.current) return
      const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)]
      const first = items[0], last = items.at(-1)
      if (!first || !last) return
      const active = document.activeElement
      if (e.shiftKey && (active === first || active === box.current)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = overflow
      before?.focus?.()
    }
  }, [])

  // Portalled: the header's backdrop-filter would otherwise trap `fixed` inside it.
  const view = (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-[3px] animate-fade-in sm:items-center sm:p-4"
      onClick={() => { if (!locked) onClose() }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label}
        className="w-full max-h-[90dvh] overflow-y-auto puff rounded-t-[24px] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] outline-none animate-slide-up sm:max-w-md sm:rounded-[24px]"
        onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  )
  return typeof document === 'undefined' ? view : createPortal(view, document.body)
}

export function Spinner() {
  return <span aria-hidden className="inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
}
