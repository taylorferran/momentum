'use client'

import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { FeedEvent } from '@/lib/model/types'
import { thin, valueAt, type Point } from '@/lib/model/series'
import { SourceIcon } from '../ui'

export function Sparkline({ pts, className, w = 60, h = 20, stroke }: { pts: readonly Point[]; className?: string; w?: number; h?: number; stroke?: string }) {
  const view = useMemo(() => {
    const list = thin([...pts], 80)
    const t0 = list[0]?.[0] ?? 0, t1 = list.at(-1)?.[0] ?? 0
    if (list.length < 2 || t1 <= t0) return null
    let lo = Infinity, hi = -Infinity
    for (const [, v] of list) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
    const span = Math.max(hi - lo, 0.02), mid = (hi + lo) / 2
    const d = list.map(([t, v], i) => `${i ? 'L' : 'M'}${(((t - t0) / (t1 - t0)) * w).toFixed(1)} ${(h / 2 - ((v - mid) / span) * (h - 4)).toFixed(1)}`).join('')
    return { d, up: list.at(-1)![1] >= list[0]![1] }
  }, [pts, w, h])
  if (!view) return null
  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ width: w, height: h }} className={clsx('shrink-0 overflow-visible', className)} aria-hidden>
      <path d={view.d} fill="none" stroke={stroke ?? (view.up ? 'var(--color-up)' : 'var(--color-down)')} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function useSize<T extends HTMLElement>(fallback = { w: 720, h: 360 }) {
  const ref = useRef<T>(null)
  const [size, setSize] = useState(fallback)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const read = () => { if (el.clientWidth) setSize({ w: el.clientWidth, h: el.clientHeight }) }
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, size] as const
}

export interface Pin { t: number; event: FeedEvent; up: boolean }

/**
 * One blue line on a pale card, the moments that moved it pinned on it as
 * chips. Tap a chip for the whole play; it is what happened as the price moved,
 * not proof of why.
 */
/** A level drawn across the chart: an entry price, a liquidation price, a take profit. */
export interface Level { v: number; label: string; color: string }

export function LineChart({ pts, fmt, zero, pins = [], className, label, levels = [] }: {
  pts: readonly Point[]; fmt: (v: number) => string; zero?: boolean; pins?: Pin[]; className?: string; label: string; levels?: Level[]
}) {
  const [box, { w, h }] = useSize<HTMLDivElement>()
  const [at, setAt] = useState<number | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const PAD_Y = 44
  const view = useMemo(() => {
    if (pts.length < 2) return null
    const t0 = pts[0]![0], t1 = pts.at(-1)![0]
    if (t1 <= t0) return null
    let lo = Infinity, hi = -Infinity
    for (const [, v] of pts) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
    if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0) }
    for (const l of levels) { lo = Math.min(lo, l.v); hi = Math.max(hi, l.v) }
    const floor = zero ? 0.5 : 0.06
    if (hi - lo < floor) { const mid = (hi + lo) / 2; lo = mid - floor / 2; hi = mid + floor / 2 }
    const x = (t: number) => ((t - t0) / (t1 - t0)) * w
    const y = (v: number) => PAD_Y + (1 - (v - lo) / (hi - lo)) * (h - PAD_Y * 2)
    let d = ''
    for (const [t, v] of thin([...pts], 500)) d += `${d ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`
    return { t0, t1, x, y, d, lo, hi }
  }, [pts, zero, w, h, levels])

  if (!view) return <div className={clsx('flex items-center justify-center rounded-[24px] border border-line text-sm text-muted', className)}>The line starts once there are two prices.</div>
  const read = (e: PointerEvent) => {
    const r = box.current?.getBoundingClientRect()
    if (!r?.width) return
    setAt(Math.round(view.t0 + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (view.t1 - view.t0)))
  }
  const hv = at === null ? null : valueAt(pts, at)
  const picked = pins.find((p) => p.event.id === open)
  const last = pts.at(-1)!
  return (
    <div className={className}>
      <div ref={box} role="img" aria-label={label} className="relative size-full touch-pan-y select-none overflow-hidden rounded-[24px] border border-line"
        onPointerMove={read} onPointerDown={read} onPointerLeave={() => setAt(null)}>
        <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="absolute inset-0 size-full" aria-hidden>
          {zero && <line x1={0} x2={w} y1={view.y(0)} y2={view.y(0)} stroke="var(--color-faint)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />}
          <path d={view.d} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          {levels.map((l) => <line key={l.label} x1={0} x2={w} y1={view.y(l.v)} y2={view.y(l.v)} stroke={l.color} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />)}
          {at !== null && <line x1={view.x(at)} x2={view.x(at)} y1={0} y2={h} stroke="var(--color-faint)" vectorEffect="non-scaling-stroke" />}
        </svg>
        {levels.map((l) => (
          <span key={l.label} className="pointer-events-none absolute right-2 -translate-y-full rounded px-1 text-[11px] font-medium tabular-nums" style={{ top: view.y(l.v) - 1, color: l.color, background: 'color-mix(in srgb, var(--color-surface) 88%, transparent)' }}>
            {l.label} {fmt(l.v)}
          </span>
        ))}
        <span className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-4 ring-accent/15" style={{ left: view.x(last[0]), top: view.y(last[1]) }} />
        {pins.map((p, i) => {
          const v = valueAt(pts, p.t) ?? last[1]
          const above = p.up ? i % 2 === 0 : i % 2 === 1
          return (
            <button key={p.event.id} type="button" onClick={(e) => { e.stopPropagation(); setOpen(open === p.event.id ? null : p.event.id) }}
              aria-pressed={open === p.event.id}
              className={clsx('absolute z-10 flex h-6 max-w-[9rem] -translate-x-1/2 items-center gap-1 rounded-md py-0.5 pl-0.5 pr-1.5 text-[12px] font-medium shadow-sm ring-1 ring-tint/10',
                above ? '-translate-y-[calc(100%+6px)]' : 'translate-y-[6px]',
                open === p.event.id ? 'bg-ink text-page' : 'bg-track text-ink')}
              style={{ left: Math.min(Math.max(view.x(p.t), 60), w - 60), top: view.y(v) }}>
              <SourceIcon source={p.event.source} kind={p.event.kind} size={18} />
              <span className="truncate">{p.event.title}</span>
            </button>
          )
        })}
        {at !== null && hv !== null && (
          <span className="pointer-events-none absolute top-3 z-20 -translate-x-1/2 rounded-md bg-ink px-2 py-1 text-[12px] font-medium text-page tabular-nums"
            style={{ left: Math.min(Math.max(view.x(at), 40), w - 40) }}>{fmt(hv)}</span>
        )}
      </div>
      {picked && (
        <p role="status" className="mt-3 flex items-start gap-2.5 text-[15px] leading-snug animate-line-in">
          <SourceIcon source={picked.event.source} kind={picked.event.kind} size={22} />
          <span><span className="font-medium">{picked.event.title}</span> <span className="text-muted">{[picked.event.clock, picked.event.detail].filter(Boolean).join(', ')}</span></span>
        </p>
      )}
    </div>
  )
}
