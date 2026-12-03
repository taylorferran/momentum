// The moments a price line turned on. Pure.

import type { FeedEvent } from './types'
import { around, type Point } from './series'

export interface Marker { event: FeedEvent; from: number; to: number }

const KINDS = new Set<FeedEvent['kind']>(['score', 'play', 'word', 'injury', 'news'])
const GAP_MS = 150_000

/**
 * The entries with the biggest price change around them, at most one per stretch
 * so one swing isn't credited to five plays. It is what happened as the price
 * moved, not proof of why.
 */
export function markers(events: Iterable<FeedEvent>, pts: readonly Point[], max = 8, min = 0.03): Marker[] {
  const all: Marker[] = []
  for (const event of events) {
    if (!KINDS.has(event.kind)) continue
    const a = around(pts, event.at)
    if (a && Math.abs(a.to - a.from) >= min) all.push({ event, ...a })
  }
  const size = (m: Marker) => Math.abs(m.to - m.from)
  // A score explains a swing better than a foul in the same half minute.
  all.sort((a, b) => Math.round((size(b) - size(a)) * 50) || Number(b.event.kind === 'score') - Number(a.event.kind === 'score') || a.event.at.localeCompare(b.event.at))
  const out: Marker[] = []
  for (const m of all) {
    if (out.length >= max) break
    if (out.some((o) => Math.abs(Date.parse(o.event.at) - Date.parse(m.event.at)) < GAP_MS)) continue
    out.push(m)
  }
  return out.sort((a, b) => a.event.at.localeCompare(b.event.at))
}
