// What the Perps screens say about an event trigger: what arming it costs, what it
// would have paid on the last score of that kind, how it meets a position already
// held, and whether it can be armed now. Client-safe.

import type { FeedSet, Result } from '@/lib/sim/feed'
import { feedOf, money, type Position, type Trigger, type TriggerOn } from '@/lib/sim/exchange'
import { premiumOf, rateFor, type Rates } from '@/lib/sim/premium'
import { valueAt } from '@/lib/model/series'

/** The side whose score sets a trigger off, for its rate. */
export const scorer = (on: TriggerOn): 'home' | 'away' | 'other' =>
  on.kind === 'homeScores' ? 'home' : on.kind === 'awayScores' ? 'away' : on.kind === 'nextScoreBy' ? on.side : 'other'

/** Dollars to arm a trigger for `contracts` (for a close, the contracts held), or null if the house isn't arming them here. */
export function armCost(rates: Rates | null, on: TriggerOn, contracts: number): number | null {
  if (!rates || !(contracts > 0)) return null
  return premiumOf(rateFor(rates, scorer(on)), contracts)
}

/**
 * What a trigger of `signed` contracts (positive long) on `r` would have made on the last
 * score by `side`: the price just before it to the price two minutes after. Null if there
 * hasn't been one, or the line doesn't reach it.
 */
export function lastScorePaid(fs: FeedSet, r: Result, side: 'home' | 'away', signed: number): { paid: number; label: string; from: number; to: number } | null {
  const f = feedOf(fs, r)
  const p = [...fs.plays].reverse().find((x) => x.kind === side)
  if (!f || !p || !f.line.length) return null
  const from = valueAt(f.line, p.t - 1)
  const to = valueAt(f.line, Math.min(fs.now, p.t + 120))
  if (from === null || to === null) return null
  return { paid: signed * (to - from), label: p.label, from, to }
}

/** How a trigger meets the position already held on its market, in words; null when nothing is held. */
export function meetsPosition(held: Position | undefined, d: Trigger['do']): string | null {
  if (!held || !held.size) return null
  const n = Math.abs(held.size)
  const mine = held.size > 0 ? 'Up' : 'Down'
  if (d.kind === 'close') return `Closes all ${n.toLocaleString()} of your ${mine}`
  const signed = d.side === 'long' ? d.size : -d.size
  if (Math.sign(signed) === Math.sign(held.size)) return `Adds to your ${n.toLocaleString()} ${mine}`
  if (d.size <= n) return `Closes ${d.size.toLocaleString()} of your ${n.toLocaleString()} ${mine}`
  return `Closes your ${n.toLocaleString()} ${mine}, then ${d.side === 'long' ? 'Up' : 'Down'} ${(d.size - n).toLocaleString()}`
}

/** Why a trigger can't be armed now, or null if it can. */
export function cantArm(status: 'live' | 'halted' | 'final' | undefined, rates: Rates | null): string | null {
  if (status === 'final') return 'This market has settled.'
  if (status === 'halted') return 'Triggers can’t be armed while the market is halted: a score may already be in.'
  if (!rates) return 'The house isn’t arming triggers on this market yet.'
  return null
}

/** A trigger's state in a few words: how long it stays armed, and what it cost. */
export function armedText(t: Trigger, now: number): string {
  const left = t.until ? Math.max(0, Math.ceil((t.until - now) / 60)) : null
  const paid = t.premium ? ` · paid ${money(t.premium)}` : ''
  return left === null ? `Waiting for the play${paid}` : left > 0 ? `Armed, ${left} min left${paid}` : `Lapsing${paid}`
}
