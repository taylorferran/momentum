'use client'

// A Polymarket order through Jupiter: our server asks Jupiter to build it, the
// wallet signs it here, Jupiter sends it, then its keepers fill it.

import { getBase64Decoder, getBase64Encoder } from '@solana/kit'
import { call } from './api'
import { signTransaction, type Connected } from './wallet'

export const JUP_MIN_USD = 5

export interface BuiltOrder {
  transaction: string
  context: Record<string, unknown> | null
  orderPubkey: string | null
  contracts: number | null
  costUsd: number | null
  feeUsd: number | null
  payoutUsd: number | null
  limitUsd: number | null
}

/** A build is good for about a minute (its blockhash), so one older than this is rebuilt. */
export const FRESH_MS = 40_000

export const buildBuy = (wallet: string, marketId: string, side: 'yes' | 'no', amountUsd: number) =>
  call<BuiltOrder>('/api/jupiter/order', { method: 'POST', body: { wallet, marketId, side, amountUsd } })

export const buildSell = (wallet: string, positionId: string) =>
  call<BuiltOrder>('/api/jupiter/order', { method: 'POST', body: { wallet, positionId } })

export type Fill = 'waiting' | 'filled' | 'failed' | 'unknown'

/**
 * Sign, then hand to Jupiter. Returns as soon as Jupiter has it: the fill
 * comes after, from its keepers, and is followed separately.
 */
export async function place(c: Connected, b: BuiltOrder, onSigned?: () => void): Promise<{ signature: string | null; orderPubkey: string | null }> {
  const signed = await signTransaction(c, getBase64Encoder().encode(b.transaction) as Uint8Array)
  onSigned?.()
  const r = await call<{ ok: boolean; signature: string | null; error: string | null }>('/api/jupiter/execute', {
    method: 'POST', body: { wallet: c.account.address, signedTransaction: getBase64Decoder().decode(signed), context: b.context },
  })
  if (!r.ok) throw new Error(r.error ? friendlyJup(r.error) : 'Jupiter couldn’t send this order. Nothing was taken from your wallet.')
  return { signature: r.signature, orderPubkey: b.orderPubkey }
}

/** Jupiter's word on one order. Null while it doesn't say yet. */
export async function fillOf(orderPubkey: string): Promise<Fill | null> {
  try {
    const s = (await call<{ status: string }>(`/api/jupiter/status?order=${orderPubkey}`)).status.toLowerCase()
    return s === 'filled' ? 'filled' : s === 'failed' ? 'failed' : null
  } catch {
    return null // a missed poll is not a failed order
  }
}

export function friendlyJup(raw: string): string {
  const m = raw.toLowerCase()
  if (m.includes('insufficient')) return 'Not enough USDC in this wallet for this order, fees included.'
  if (m.includes('reject') || m.includes('denied') || m.includes('cancel')) return 'You cancelled the request in your wallet.'
  if (m.includes('blockhash') || m.includes('expired')) return 'The order went stale before it was sent. Review it again.'
  return raw.length > 160 ? 'The order failed. Try again.' : raw
}

/**
 * What a whole-position sale should bring in, after fees. Jupiter's build for a
 * sale names no proceeds (its order cost is 0 for a sell at market), so this is
 * worked out: about the contracts at today's price, and at least the contracts at
 * the fill floor. Null where a figure is missing, never a guess.
 */
export function saleEstimate(b: BuiltOrder, p: { contracts: number; markPriceUsd: number | null }): { about: number | null; atLeast: number | null } {
  const n = b.contracts ?? p.contracts
  const fee = b.feeUsd ?? 0
  const gross = b.costUsd !== null && b.costUsd > 0 ? b.costUsd : p.markPriceUsd !== null ? n * p.markPriceUsd : null
  const net = (v: number | null) => (v === null ? null : Math.max(0, v - fee))
  return { about: net(gross), atLeast: net(b.limitUsd === null ? null : n * b.limitUsd) }
}
