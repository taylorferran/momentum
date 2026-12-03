'use client'

import clsx from 'clsx'
import { useSyncExternalStore, type ReactNode } from 'react'
import type { Game, Team } from '@/lib/model/types'

/** A row of short choices, the picked one raised: "1D 1W 1M All". */
export function Segmented<T extends string>({ value, options, onChange, label, className }: {
  value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; label: string; className?: string
}) {
  return (
    <div role="group" aria-label={label} className={clsx('inline-flex items-center gap-1', className)}>
      {options.map(([v, text]) => (
        <button key={v} onClick={() => onChange(v)} aria-pressed={v === value}
          className={clsx('h-9 whitespace-nowrap rounded-full px-3.5 text-[15px] transition-colors',
            v === value ? 'pill text-ink' : 'text-dim hover:text-ink')}>
          {text}
        </button>
      ))}
    </div>
  )
}

/** Large text tabs: the page's sections. The picked one in ink, the rest grey. */
export function TextTabs<T extends string>({ value, options, onChange, label, className }: {
  value: T; options: readonly (readonly [T, string, number?])[]; onChange: (v: T) => void; label: string; className?: string
}) {
  return (
    <div role="tablist" aria-label={label} className={clsx('scrollbar-hide -mx-4 flex gap-4 overflow-x-auto px-4 md:gap-5', className)}>
      {options.map(([v, text, n]) => (
        <button key={v} role="tab" aria-selected={v === value} onClick={() => onChange(v)}
          className={clsx('flex h-11 shrink-0 items-center gap-1.5 text-[22px] tracking-tight transition-colors md:text-[24px]', v === value ? 'text-ink' : 'text-[#a3a3a8] hover:text-second')}>
          {text}
          {!!n && <span className="text-[13px] tabular-nums text-dim">{n}</span>}
        </button>
      ))}
    </div>
  )
}

const WIDE = '(min-width: 1024px)'
/** Room for the side card. The server assumes yes; nothing is drawn until the stream opens anyway. */
export function useWide(): boolean {
  return useSyncExternalStore(
    (on) => { const m = matchMedia(WIDE); m.addEventListener('change', on); return () => m.removeEventListener('change', on) },
    () => matchMedia(WIDE).matches, () => true)
}

/** A choice in a sideways list. */
export function Chip({ on, onClick, children, label }: { on: boolean; onClick: () => void; children: ReactNode; label?: string }) {
  return (
    <button onClick={onClick} aria-pressed={on} aria-label={label}
      className={clsx('flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium', on ? 'pill-on' : 'pill text-second')}>
      {children}
    </button>
  )
}

export function ChipRow({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <div role="group" aria-label={label} className={clsx('scrollbar-hide -mx-4 flex gap-2 overflow-x-auto px-4 py-1.5', className)}>{children}</div>
}

/** A team as a coin with its code. */
export function TeamBall({ team, size = 44, className }: { team: Team; size?: number; lit?: boolean; className?: string }) {
  return (
    <span aria-hidden style={{ width: size, height: size, fontSize: Math.round(size * 0.3) }}
      className={clsx('ball inline-flex shrink-0 items-center justify-center rounded-full font-semibold uppercase tracking-tight', className)}>
      {team.code}
    </span>
  )
}

export function leader(g: Game): 'home' | 'away' | null {
  if (!g.score || g.status === 'scheduled' || g.score.home === g.score.away) return null
  return g.score.home > g.score.away ? 'home' : 'away'
}

/** Small grey label over a big number, no box. */
export function Stat({ label, children, note, className }: { label: string; children: ReactNode; note?: ReactNode; className?: string }) {
  return (
    <div className={clsx('min-w-0', className)}>
      <dt className="text-[15px] text-muted">{label}</dt>
      <dd className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap text-[26px] font-medium tracking-tight tabular-nums md:text-[32px]">
        {children}
        {note && <span className="text-[15px] font-normal tracking-normal text-muted">{note}</span>}
      </dd>
    </div>
  )
}

export function Panel({ title, children, action, className }: { title?: ReactNode; children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <section className={clsx('flat rounded-[20px] p-4 md:p-5', className)}>
      {(title || action) && (
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-[17px] font-medium">{title}</h2>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}
