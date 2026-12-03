import type { UnifiedPosition } from './types'

export interface Exposure {
  count: number
  stakedUsd: number
  valueUsd: number
  /** Over positions whose cost and value are both known. */
  pnlUsd: number | null
  /** Positions left out of `pnlUsd` because a figure is missing. */
  unknown: number
}

/**
 * One number for a set of positions. A position with a missing cost or value
 * is counted in `unknown` and left out of all three sums: adding its value
 * without its cost would show a profit nobody made.
 */
export function exposure(positions: Iterable<UnifiedPosition>): Exposure {
  const out: Exposure = { count: 0, stakedUsd: 0, valueUsd: 0, pnlUsd: null, unknown: 0 }
  for (const p of positions) {
    // Play tokens are not dollars.
    if (p.tokens) continue
    out.count++
    if (p.costUsd === null || p.valueUsd === null) {
      out.unknown++
      continue
    }
    out.stakedUsd += p.costUsd
    out.valueUsd += p.valueUsd
    out.pnlUsd = (out.pnlUsd ?? 0) + (p.valueUsd - p.costUsd)
  }
  return out
}

/** Value of everything priced, cost known or not. Never shown as profit. */
export function worth(positions: Iterable<UnifiedPosition>): number {
  let sum = 0
  for (const p of positions) if (!p.tokens && p.valueUsd !== null) sum += p.valueUsd
  return sum
}
