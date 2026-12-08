'use client'

import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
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

/** A level drawn across the chart: an entry price, a liquidation price, a take profit. */
export interface Level { v: number; label: string; color: string }

/** A step that gives about `n` gridlines across `span`, from 1, 2, 2.5 and 5 times a power of ten. */
function niceStep(span: number, n: number): number {
  const raw = span / n, mag = 10 ** Math.floor(Math.log10(raw))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * mag >= raw) return m * mag
  return 10 * mag
}
const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800] as const
const hm = (t: number, secs: boolean) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(secs ? { second: '2-digit' as const } : {}) })

/** Right-hand tags pushed apart so none sits on another. */
function spread<T extends { y: number }>(tags: T[], gap: number, top: number, bottom: number): T[] {
  const out = [...tags].sort((a, b) => a.y - b.y)
  for (let i = 1; i < out.length; i++) if (out[i]!.y - out[i - 1]!.y < gap) out[i] = { ...out[i]!, y: out[i - 1]!.y + gap }
  const over = (out.at(-1)?.y ?? 0) - bottom
  if (over > 0) for (let i = out.length - 1; i >= 0; i--) out[i] = { ...out[i]!, y: Math.max(top, out[i]!.y - over) }
  return out
}

const AXIS_W = 52
const AXIS_H = 26

/**
 * A price over time, drawn to be read at a glance: a few gridlines with their
 * prices on the right, times along the bottom, the line with a faint wash under
 * it, and the price now as a tag on the axis. Levels (entry, liquidation, the
 * start of a Swing window) are dashed lines with their own tags. Plays are small
 * dots on the line: what happened as the price moved, not proof of why. Hover or
 * drag anywhere to read the price and time; near a play it names the play.
 */
export function LineChart({ pts, fmt, zero, pins = [], className, label, levels = [], tick, until, band, stroke = 'var(--color-accent)', corners, minSpan, split }: {
  pts: readonly Point[]; fmt: (v: number) => string; zero?: boolean; pins?: Pin[]; className?: string; label: string; levels?: Level[]
  /** A gridline's label, given the step between gridlines. Default: `fmt`. */
  tick?: (v: number, step: number) => string
  /** Run the time axis on to here (a Swing window's end), so the line fills in as it goes. */
  until?: number
  /** A stretch of time to shade (the window being traded). */
  band?: readonly [number, number]
  stroke?: string
  /** Words in the chart's top and bottom left corners: what up and down mean. */
  corners?: { top: ReactNode; bottom: ReactNode }
  /**
   * The least the price axis spans. Default: about 30px a cent, so a quiet line
   * stays quiet instead of zooming a half-cent wobble to the chart's full height.
   */
  minSpan?: number
  /** A price that splits the chart in two (a Swing window's price to beat): above it is washed green, below it red, in place of the wash under the line. */
  split?: number
}) {
  const [box, { w, h }] = useSize<HTMLDivElement>()
  const [at, setAt] = useState<number | null>(null)
  const [hot, setHot] = useState<string | null>(null)
  const plotW = Math.max(0, w - AXIS_W)
  const top = corners ? 30 : 14
  const bottom = h - AXIS_H - 8
  const view = useMemo(() => {
    if (pts.length < 2) return null
    // The axis covers the whole band: a window that began before the line did (a game that just
    // kicked off) would otherwise put the band's left edge off the chart.
    const t0 = Math.min(pts[0]![0], band?.[0] ?? Infinity), t1 = Math.max(pts.at(-1)![0], until ?? 0)
    if (t1 <= t0) return null
    let lo = Infinity, hi = -Infinity
    for (const [, v] of pts) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
    if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0) }
    for (const l of levels) { lo = Math.min(lo, l.v); hi = Math.max(hi, l.v) }
    const floor = zero ? 0.5 : minSpan ?? Math.max(0.04, (bottom - top) / 3000)
    if (hi - lo < floor) { const mid = (hi + lo) / 2; lo = mid - floor / 2; hi = mid + floor / 2 }
    const pad = (hi - lo) * 0.12; lo -= pad; hi += pad
    const step = niceStep(hi - lo, 4)
    const grid: number[] = []
    for (let g = Math.ceil(lo / step) * step; g <= hi; g += step) grid.push(Math.round(g * 1e6) / 1e6)
    const x = (t: number) => ((t - t0) / (t1 - t0)) * plotW
    const y = (v: number) => top + (1 - (v - lo) / (hi - lo)) * (bottom - top)
    const tstep = TIME_STEPS.find((s) => (t1 - t0) / s <= Math.max(2, Math.floor(plotW / 110))) ?? 10800
    const times: number[] = []
    // With a corner word on the time axis's row, the times keep clear of it.
    for (let t = Math.ceil(t0 / tstep) * tstep; t <= t1; t += tstep) if (x(t) > (corners ? 140 : 24) && x(t) < plotW - 24) times.push(t)
    let d = ''
    for (const [t, v] of thin([...pts], 600)) d += `${d ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`
    const last = pts.at(-1)!
    const area = `${d}L${x(last[0]).toFixed(1)} ${bottom}L${x(pts[0]![0]).toFixed(1)} ${bottom}Z`
    return { t0, t1, x, y, d, area, grid, step, times, secs: tstep < 60, last }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- band is a fresh array each render; its ends are what matter
  }, [pts, zero, plotW, top, bottom, levels, until, minSpan, !corners, band?.[0], band?.[1]])

  if (!view) return (
    <div className={clsx('flex flex-col', className)}>
      <div ref={box} className="grid min-h-0 flex-1 place-items-center rounded-[16px] bg-tint/[0.02] text-sm text-muted">The line starts once there are two prices.</div>
    </div>
  )
  // Hover or drag anywhere: a dot follows the line and a note beside it gives
  // the price and the time. Near a play, it snaps to the play and names it.
  const flags = pins.map((p) => ({ p, x: view.x(p.t), v: valueAt(pts, p.t) ?? view.last[1] }))
  const read = (e: PointerEvent) => {
    const r = box.current?.getBoundingClientRect()
    if (!r?.width) return
    const px = e.clientX - r.left
    const near = flags.reduce<(typeof flags)[number] | null>((best, f) => (Math.abs(f.x - px) <= 12 && (!best || Math.abs(f.x - px) < Math.abs(best.x - px)) ? f : best), null)
    if (near) { setHot(near.p.event.id); setAt(near.p.t); return }
    setHot(null)
    const f = Math.min(1, Math.max(0, px / Math.max(1, plotW)))
    setAt(Math.min(view.last[0], Math.round(view.t0 + f * (view.t1 - view.t0))))
  }
  const leave = () => { setAt(null); setHot(null) }
  const hv = at === null ? null : valueAt(pts, at)
  const play = flags.find((f) => f.p.event.id === hot)?.p ?? null
  const lastY = view.y(view.last[1])
  const tags = spread([
    { key: 'now', y: lastY, text: fmt(view.last[1]), color: stroke, solid: true },
    ...levels.map((l) => ({ key: l.label, y: view.y(l.v), text: fmt(l.v), color: l.color, solid: false })),
  ], 22, 10, bottom)
  const tickText = (g: number) => (tick ? tick(g, view.step) : fmt(g))
  const hx = at === null ? 0 : view.x(at), hy = hv === null ? 0 : view.y(hv)

  return (
    <div className={clsx('flex flex-col', className)}>
      <div ref={box} role="img" aria-label={label} className="relative min-h-0 flex-1 touch-pan-y select-none"
        onPointerMove={read} onPointerDown={read} onPointerLeave={leave}>
        <svg viewBox={`0 0 ${w} ${h}`} className="absolute inset-0 size-full overflow-visible" aria-hidden>
          {band && <rect x={Math.max(0, view.x(band[0]))} y={0} width={Math.max(0, Math.min(view.x(band[1]), plotW) - Math.max(0, view.x(band[0])))} height={bottom + 8} fill="var(--color-tint)" opacity={0.035} />}
          {view.grid.map((g) => <line key={g} x1={0} x2={plotW + 4} y1={Math.round(view.y(g)) + 0.5} y2={Math.round(view.y(g)) + 0.5} stroke="var(--color-line)" />)}
          <line x1={0} x2={plotW} y1={bottom + 8.5} y2={bottom + 8.5} stroke="var(--color-line)" />
          {zero && <line x1={0} x2={plotW} y1={view.y(0)} y2={view.y(0)} stroke="var(--color-faint)" strokeDasharray="3 4" />}
          {band && view.x(band[1]) <= plotW && <line x1={view.x(band[1])} x2={view.x(band[1])} y1={0} y2={bottom + 8} stroke="var(--color-faint)" strokeDasharray="2 4" />}
          {levels.map((l) => <line key={l.label} x1={0} x2={plotW} y1={view.y(l.v)} y2={view.y(l.v)} stroke={l.color} strokeDasharray="6 5" opacity={0.8} />)}
          {split === undefined ? <path d={view.area} fill={stroke} opacity={0.035} /> : (() => {
            const ys = Math.min(Math.max(view.y(split), 0), bottom + 8)
            return (
              <>
                <rect x={0} y={0} width={plotW} height={ys} fill="var(--color-up)" opacity={0.045} />
                <rect x={0} y={ys} width={plotW} height={Math.max(0, bottom + 8 - ys)} fill="var(--color-down)" opacity={0.045} />
              </>
            )
          })()}
          <path d={view.d} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          <line x1={view.x(view.last[0])} x2={plotW} y1={lastY} y2={lastY} stroke={stroke} strokeDasharray="2 4" opacity={0.7} />
          {/* Plays: a small dot where the line was, green if it helped this side and red if not. Hover one to read it. */}
          {flags.map(({ p, x, v }) => (
            <g key={p.event.id}>
              <circle cx={x} cy={view.y(v)} r={hot === p.event.id ? 7 : 5.5} fill="var(--color-surface)" />
              <circle cx={x} cy={view.y(v)} r={hot === p.event.id ? 4.5 : 3} fill={p.up ? 'var(--color-up)' : 'var(--color-down)'} />
            </g>
          ))}
          <circle cx={view.x(view.last[0])} cy={lastY} r={4.5} fill={stroke} />
          {at !== null && hv !== null && !play && <circle cx={hx} cy={hy} r={4.5} fill={stroke} stroke="var(--color-surface)" strokeWidth={2} />}
        </svg>

        {/* The price axis, then the tags on it. */}
        {view.grid.filter((g) => tags.every((t) => Math.abs(t.y - view.y(g)) > 14)).map((g) => (
          <span key={g} className="pointer-events-none absolute -translate-y-1/2 text-[11px] tabular-nums text-dim" style={{ top: view.y(g), left: plotW + 10 }}>{tickText(g)}</span>
        ))}
        {/* A level's name sits on its line at the left; its price is the tag on the axis. */}
        {spread(levels.map((l) => ({ ...l, y: view.y(l.v) })), 15, top + 12, bottom).map((l) => (
          <span key={l.label} className="pointer-events-none absolute left-1 -translate-y-full pb-0.5 text-[11px] font-medium" style={{ top: l.y, color: l.color }}>{l.label}</span>
        ))}
        {tags.map((t) => (
          <span key={t.key} style={{ ...(t.solid ? { background: t.color } : { color: t.color }), top: t.y, left: plotW + 4 }} className={clsx('pointer-events-none absolute z-10 -translate-y-1/2 whitespace-nowrap rounded-[6px] px-1.5 py-[3px] text-[11px] font-semibold leading-none tabular-nums', t.solid ? 'text-on-accent' : 'bg-surface ring-1')}>{t.text}</span>
        ))}
        {view.times.map((t) => (
          <span key={t} className="pointer-events-none absolute -translate-x-1/2 text-[11px] tabular-nums text-dim" style={{ left: view.x(t), top: bottom + 14 }}>{hm(t, view.secs)}</span>
        ))}

        {corners && (
          <>
            <span className="pointer-events-none absolute left-0 top-1 text-[12px] font-medium">{corners.top}</span>
            <span className="pointer-events-none absolute left-0 text-[12px] font-medium" style={{ top: bottom + 14 }}>{corners.bottom}</span>
          </>
        )}

        {/* The note for the moment under the pointer: above the dot, or under it near the top. */}
        {at !== null && hv !== null && (
          <div className={clsx('pointer-events-none absolute z-30 max-w-[220px] -translate-x-1/2 rounded-[10px] bg-raised px-2.5 py-1.5 shadow-lg ring-1 ring-tint/10', hy < 72 ? 'translate-y-3' : '-translate-y-[calc(100%+12px)]')}
            style={{ left: Math.min(Math.max(hx, 80), plotW - 80), top: hy }}>
            {play && (
              <p className="flex items-center gap-1.5 text-[12px] font-medium leading-snug text-ink">
                <SourceIcon source={play.event.source} kind={play.event.kind} size={14} />
                <span className="truncate">{play.event.title}</span>
              </p>
            )}
            <p className="whitespace-nowrap text-[13px] font-semibold tabular-nums">{fmt(hv)} <span className="font-normal text-muted">{[hm(at, view.secs), play?.event.clock].filter(Boolean).join(' · ')}</span></p>
          </div>
        )}
      </div>
    </div>
  )
}
