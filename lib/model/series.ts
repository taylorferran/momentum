// Price lines: a growing list of [seconds, value] points, sliced for the wire.
// Pure, shared by the live hub, the replay engine and the browser.

import type { SeriesPart } from './types'

export type Point = [number, number]
const PART = 20
const MAX_POINTS = 1_200

/** One line being built. Points must arrive in time order. */
export class SeriesBuf {
  private pts: Point[] = []
  /** Slices keep their number when old ones are dropped. */
  private dropped = 0

  constructor(readonly key: string, readonly gameId: string) {}

  get points(): readonly Point[] { return this.pts }

  /** History from a source, under whatever has been sampled since. */
  backfill(history: Point[]) {
    const first = this.pts[0]?.[0] ?? Infinity
    const older = history.filter((p) => p[0] < first)
    if (!older.length) return
    this.pts = thin([...older, ...this.pts], MAX_POINTS)
    this.dropped = 0
  }

  /** Add a point. An unchanged value is kept once a minute so a flat line still advances. */
  push(t: number, v: number): boolean {
    const last = this.pts.at(-1)
    if (last && t <= last[0]) return false
    if (last && last[1] === v && t - last[0] < 60) return false
    this.pts.push([t, v])
    if (this.pts.length > MAX_POINTS) {
      this.pts.splice(0, PART)
      this.dropped++
    }
    return true
  }

  parts(): SeriesPart[] {
    const out: SeriesPart[] = []
    for (let i = 0; i < this.pts.length; i += PART) {
      const n = this.dropped + i / PART
      out.push({ id: `${this.key}#${n}`, key: this.key, gameId: this.gameId, n, pts: this.pts.slice(i, i + PART) })
    }
    return out
  }
}

/** Evenly fewer points, always keeping the ends. */
export function thin(pts: Point[], max: number): Point[] {
  if (pts.length <= max) return pts
  const step = (pts.length - 1) / (max - 1)
  return Array.from({ length: max }, (_, i) => pts[Math.round(i * step)]!)
}

/** Every line in a state, reassembled. */
export function joinSeries(parts: Iterable<SeriesPart>): Map<string, Point[]> {
  const by = new Map<string, SeriesPart[]>()
  for (const p of parts) by.set(p.key, [...(by.get(p.key) ?? []), p])
  const out = new Map<string, Point[]>()
  for (const [key, list] of by) out.set(key, list.sort((a, b) => a.n - b.n).flatMap((p) => p.pts))
  return out
}

/** Value at `t`: the last point at or before it, unless that is older than `maxAge` seconds. */
export function valueAt(pts: readonly Point[], t: number, maxAge = Infinity): number | null {
  let lo = 0, hi = pts.length - 1, hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (pts[mid]![0] <= t) { hit = mid; lo = mid + 1 } else hi = mid - 1
  }
  if (hit < 0) return null
  const p = pts[hit]!
  return t - p[0] > maxAge ? null : p[1]
}

const BEFORE_S = 20
const AFTER_S = 100
const STALE_S = 420

/**
 * The price just before something happened and shortly after. Null when the line
 * has no recent point on both sides: a gap is not a flat price.
 */
export function around(pts: readonly Point[], at: string): { from: number; to: number } | null {
  const t = Date.parse(at) / 1000
  const last = pts.at(-1)
  if (!Number.isFinite(t) || !last || last[0] < t + 20) return null
  const from = valueAt(pts, t - BEFORE_S, STALE_S)
  const to = valueAt(pts, Math.min(t + AFTER_S, last[0]), STALE_S)
  return from === null || to === null ? null : { from, to }
}
