// Lock profit: how much a wallet stands to win or lose on one result across
// every venue, and the perps trade that makes it the same either way. Client-safe.

import type { Game, Market, UnifiedPosition } from './types'

export type Result = 'home' | 'away' | 'draw'

export interface Exposure {
  result: Result
  /** What the counted positions pay if the result happens. */
  win: number
  /** What they pay if it doesn't. */
  lose: number
  /** What was paid for them. */
  cost: number
  /** win - lose, in contracts: positive means the wallet wants the result. */
  net: number
  counted: UnifiedPosition[]
  /** Positions on this game a lock can't cover, with why. */
  left: { p: UnifiedPosition; why: string }[]
}

const LOCKABLE = new Set(['world', 'polymarket', 'kalshi'])

/**
 * Net exposure to one result. In soccer only markets on that result count
 * (an away bet is not "home loses": the draw sits between). In a two-way game
 * a bet on the other side is the same as No on this one.
 */
export function exposure(g: Game, result: Result, positions: UnifiedPosition[], markets: Record<string, Market>): Exposure {
  const soccer = g.league === 'epl'
  const other: Result | null = soccer ? null : result === 'home' ? 'away' : result === 'away' ? 'home' : null
  const out: Exposure = { result, win: 0, lose: 0, cost: 0, net: 0, counted: [], left: [] }
  for (const p of positions) {
    if (p.gameId !== g.id || (p.status !== 'open' && p.status !== 'locked')) continue
    const m = markets[p.marketId]
    if (!LOCKABLE.has(p.venue)) { out.left.push({ p, why: 'Words aren’t a win chance' }); continue }
    if (!m || m.kind !== 'winner' || !m.pick) {
      if (m && (m.kind === 'spread' || m.kind === 'total')) out.left.push({ p, why: 'Not covered by this lock' })
      continue
    }
    const onThis = m.pick === result
    if (!onThis && m.pick !== other) continue
    if (p.costUsd === null || p.tokens) { out.left.push({ p, why: 'What was paid isn’t known' }); continue }
    const yesOnResult = onThis ? p.side === 'yes' : p.side === 'no'
    if (yesOnResult) out.win += p.contracts
    else out.lose += p.contracts
    out.cost += p.costUsd
    out.counted.push(p)
  }
  out.net = out.win - out.lose
  return out
}

/** Perps fees, as a share of notional (taker). */
export const TAKER = 0.00035
/** Buffer for funding held in a covered account, as a share of notional. */
export const FUNDING_BUFFER = 0.01

export interface Lock {
  /** Contracts to trade: short when net > 0, long when net < 0. */
  side: 'long' | 'short'
  size: number
  price: number
  /** The same whichever way the game goes. */
  locked: number
  fees: number
  /** Collateral the covered account holds until full time. */
  collateral: number
}

/** The hedge for a share (0..1) of the exposure, at the price the perp would fill at. */
export function lock(e: Exposure, price: number, share = 1): Lock | null {
  const size = Math.abs(e.net) * Math.min(1, Math.max(0, share))
  if (size < 0.01 || price <= 0 || price >= 1) return null
  const side = e.net > 0 ? 'short' : 'long'
  const fees = size * price * TAKER
  const hedged = (e.net > 0 ? 1 : -1) * size
  // Partial: what's left unhedged still swings, so "locked" is the floor of the two outcomes.
  const ifWin = e.win - e.cost - hedged * (1 - price) - fees
  const ifLose = e.lose - e.cost + hedged * price - fees
  const worst = side === 'short' ? size * (1 - price) : size * price
  return { side, size, price, locked: Math.min(ifWin, ifLose), fees, collateral: worst + fees + size * price * FUNDING_BUFFER }
}

/** What the wallet gets at full time, either way, with a share of the exposure hedged. */
export function outcomes(e: Exposure, l: Lock | null): { ifWin: number; ifLose: number } {
  const hedged = l ? (l.side === 'short' ? 1 : -1) * l.size : 0
  const fees = l?.fees ?? 0
  const p = l?.price ?? 0
  return { ifWin: e.win - e.cost - hedged * (1 - p) - fees, ifLose: e.lose - e.cost + hedged * p - fees }
}
