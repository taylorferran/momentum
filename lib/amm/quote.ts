// What a buy would do, for the trade sheet. Pure and client-safe.

import { estimateBuyCost, impliedYesPrice, redeemPayoutBaseUnits, sharesForStake, type PoolWord } from './math'
import type { AmmPool } from '../model/types'

export interface BuyQuote {
  shares: bigint
  /** LMSR cost before the fee. */
  cost: bigint
  fee: bigint
  total: bigint
  /** USDC base units a winning position pays, net of the market's rake. */
  payout: bigint
  priceBefore: number
  priceAfter: number
}

export const poolWord = (p: AmmPool): PoolWord => ({ yesQuantity: BigInt(p.yesQty), noQuantity: BigInt(p.noQty) })

export function quoteBuy(pool: AmmPool, side: 'yes' | 'no', stake: bigint): BuyQuote | null {
  const word = poolWord(pool)
  const b = BigInt(pool.b)
  const dir = side === 'yes' ? 'YES' : 'NO'
  if (b <= 0n || stake <= 0n) return null
  const shares = sharesForStake(word, b, dir, stake, pool.feeBps)
  if (shares <= 0n) return null
  const cost = estimateBuyCost(word, b, dir, shares)
  const fee = (cost * BigInt(pool.feeBps)) / 10_000n
  const after: PoolWord = side === 'yes'
    ? { ...word, yesQuantity: word.yesQuantity + shares }
    : { ...word, noQuantity: word.noQuantity + shares }
  const sidePrice = (w: PoolWord) => (side === 'yes' ? impliedYesPrice(w, b) : 1 - impliedYesPrice(w, b))
  return {
    shares, cost, fee, total: cost + fee,
    payout: redeemPayoutBaseUnits(shares, pool.rakeBps),
    priceBefore: sidePrice(word),
    priceAfter: sidePrice(after),
  }
}
