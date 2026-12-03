'use client'

// A real buy on a Mentioned paid Yes/No word: fresh pool, limits, simulation,
// wallet signature, broadcast through Mentioned's proxy, confirmation.

import {
  address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage,
  getTransactionEncoder, pipe, setTransactionMessageComputeUnitLimit, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, type Blockhash, type Instruction,
} from '@solana/kit'
import {
  createAtaIx, createBuyIx, decodeBase64, deserializeMarketAccount, getAssociatedTokenAddress, MarketStatus,
  signatureOf, USDC_MINT,
} from '../amm/sdk'
import { MAX_POSITION_USDC, MIN_BUY_USDC, USDC } from '../amm/config'
import { quoteBuy, type BuyQuote } from '../amm/quote'
import type { AmmPool } from '../model/types'
import { call, ApiError } from './api'
import { signTransaction, type Connected } from './wallet'

const MIN_SOL_LAMPORTS = 4_000_000n
const ATTESTATION_RPC_CODE = -32050

export class AttestationRequired extends Error {}
/** The transaction was sent but not seen to land. It may still go through. */
export class Unconfirmed extends Error {
  constructor(readonly signature: string) {
    super('Sent, but not confirmed yet. Check your positions before trying again.')
  }
}

interface Rpc<T> { result?: T; error?: { code?: number; message?: string } }

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  let r: Rpc<T>
  try {
    r = await call<Rpc<T>>('/api/mentioned/rpc', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params } })
  } catch (e) {
    const code = e instanceof ApiError ? (e.body as Rpc<T> | null)?.error?.code : undefined
    if (code === ATTESTATION_RPC_CODE) throw new AttestationRequired('Confirm the trading rules for this market first.')
    throw e
  }
  if (r.error?.code === ATTESTATION_RPC_CODE) throw new AttestationRequired('Confirm the trading rules for this market first.')
  if (r.error || r.result === undefined) throw new Error(r.error?.message ?? 'No answer from the network')
  return r.result
}

export const friendly = (raw: string): string => {
  const m = raw.toLowerCase()
  if (m.includes('max_cost') || m.includes('slippage')) return 'The price moved while your trade was processing. Try again.'
  if (m.includes('not open for trading') || m.includes('paused') || m.includes('locked') || m.includes('locks_at')) return 'Trading is closed for this word.'
  if (m.includes('already resolved')) return 'This word has already resolved.'
  if (m.includes('reject') || m.includes('denied') || m.includes('cancel')) return 'You cancelled the request in your wallet.'
  if (m.includes('insufficient')) return 'Not enough USDC for this trade.'
  return raw.length > 160 ? 'The trade failed. Try again.' : raw
}

export interface Ticket { pool: AmmPool; market: NonNullable<ReturnType<typeof deserializeMarketAccount>>; spent: (side: 'yes' | 'no') => bigint }

export async function loadTicket(marketId: string, wordIndex: number): Promise<Ticket> {
  const t = await call<{ account: string; spend: Record<string, number> }>(`/api/mentioned/ticket?marketId=${marketId}`)
  const market = deserializeMarketAccount(decodeBase64(t.account))
  const w = market?.words[wordIndex]
  if (!market || !w) throw new Error('Could not read this market, try again')
  return {
    market,
    pool: {
      marketId, wordIndex, yesQty: String(w.yesQuantity), noQty: String(w.noQuantity),
      b: String(market.liquidityParamB), feeBps: market.tradeFeeBps, rakeBps: market.redeemRakeBps,
    },
    spent: (side) => BigInt(Math.max(0, Math.round(t.spend[`${wordIndex}:${side === 'yes' ? 0 : 1}`] ?? 0))),
  }
}

export async function buyWord(c: Connected, pool: AmmPool, side: 'yes' | 'no', stake: bigint): Promise<{ signature: string; quote: BuyQuote }> {
  const owner = address(c.account.address)
  const t = await loadTicket(pool.marketId, pool.wordIndex)
  const word = t.market.words[pool.wordIndex]!
  const locksAt = Number(t.market.locksAt) * 1000
  if (t.market.status !== MarketStatus.Open || word.locked || word.outcome !== null || (locksAt > 0 && Date.now() >= locksAt)) {
    throw new Error('Trading is closed for this word.')
  }
  if (stake < MIN_BUY_USDC) throw new Error(`The smallest buy is $${(Number(MIN_BUY_USDC) / USDC).toFixed(2)}`)
  if (t.spent(side) + stake > MAX_POSITION_USDC) {
    throw new Error(`The limit is $${Number(MAX_POSITION_USDC) / USDC} per word and side`)
  }
  const quote = quoteBuy(t.pool, side, stake)
  if (!quote) throw new Error('That amount is too small')

  const usdcAta = await getAssociatedTokenAddress(USDC_MINT, owner)
  const [sol, usdcAcct] = await Promise.all([
    rpc<{ value: number }>('getBalance', [owner]),
    rpc<{ value: { amount: string } }>('getTokenAccountBalance', [usdcAta]).catch(() => ({ value: { amount: '0' } })),
  ])
  const usdc = BigInt(usdcAcct.value.amount)
  if (usdc < quote.total) throw new Error(`You have $${(Number(usdc) / USDC).toFixed(2)} of USDC in this wallet`)
  if (BigInt(sol.value) < MIN_SOL_LAMPORTS) throw new Error('This wallet needs about 0.004 SOL for network fees')

  // 2% slippage, never above the balance: at Max a moved price should fail as a
  // price move, not as missing funds.
  const ceiling = quote.total + quote.total / 50n
  const maxCost = ceiling > usdc ? usdc : ceiling
  const ixs: Instruction[] = [
    await createAtaIx(owner, owner, USDC_MINT),
    await createAtaIx(owner, owner, side === 'yes' ? word.yesMint : word.noMint),
    await createBuyIx(owner, t.market.marketId, pool.wordIndex, side === 'yes' ? 'YES' : 'NO', quote.shares, maxCost),
  ]

  const { value: bh } = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }])
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(owner, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as Blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, m),
    (m) => setTransactionMessageComputeUnitLimit(1_400_000, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  )
  const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)))

  const sim = await rpc<{ value: { err: unknown; logs?: string[] | null } }>('simulateTransaction', [
    toBase64(bytes), { encoding: 'base64', sigVerify: false, commitment: 'confirmed', replaceRecentBlockhash: true },
  ])
  if (sim.value.err) {
    const named = sim.value.logs?.map((l) => /Error Message: (.+)/.exec(l)?.[1]).find(Boolean)
    throw new Error(named ?? `Simulation failed: ${JSON.stringify(sim.value.err)}`)
  }

  const signed = await signTransaction(c, bytes)
  const signature = signatureOf(signed)
  await rpc<string>('sendTransaction', [toBase64(signed), { encoding: 'base64', skipPreflight: true, preflightCommitment: 'confirmed' }])
  await confirm(signature)
  return { signature, quote }
}

async function confirm(signature: string): Promise<void> {
  const deadline = Date.now() + 30_000
  let wait = 1_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, wait))
    wait = Math.min(wait + 500, 2_500)
    let status: { err: unknown; confirmationStatus?: string } | null | undefined
    try {
      const r = await rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[signature]])
      status = r.value[0]
    } catch {
      continue // a missed poll is not a failed transaction
    }
    if (status?.err) throw new Error('The trade failed on chain. You were not charged for it.')
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return
  }
  throw new Unconfirmed(signature)
}

export function toBase64(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}
