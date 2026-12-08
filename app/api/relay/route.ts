import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { clientIp, fits, limited, limitedKey, readBody, refuse, sameOrigin, spend } from '@/lib/server/request'
import { inspect, rentFunded } from '@/lib/server/relay'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// The fee relay: hands a transaction the trader (or their one-tap key) has signed to
// Kora, which checks it touches only Momentum's programs, adds the fee payer's
// signature and sends it. GET gives the fee payer's address to build with. Kora's
// URL stays on the server (KORA_URL); the browser only ever talks to this route.
//
// The speed bump: an order that takes liquidity on Perps or Swing must carry the
// relay key's signature (the programs check it), so it can only reach the chain
// through here, and here it waits RELAY_TAKER_DELAY_MS (default 2 s) before Kora
// signs. A trader who sees a goal on TV first can't beat the bot's halt to the
// house's old quotes. Each signing key is limited too (RELAY_PER_KEY a minute).
//
// The fee payer funds the rent of accounts trading opens, so `lib/server/relay.ts` refuses a
// transaction that would have it fund anything else, and the rent it would fund (measured
// by simulating) is held to a daily budget per IP and for everyone (RELAY_RENT_*_SOL).

const KORA_URL = process.env.KORA_URL ?? 'http://127.0.0.1:3102'

async function kora<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(KORA_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(process.env.KORA_API_KEY ? { 'x-api-key': process.env.KORA_API_KEY } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  })
  const j = (await r.json().catch(() => null)) as { result?: T; error?: { message?: string } } | null
  if (!j) throw new Error(`Kora answered HTTP ${r.status}`)
  if (j.error) {
    const msg = j.error.message ?? 'Kora refused the transaction'
    // Kora couldn't reach its own RPC (a dropped connection after a quiet spell): the
    // transaction wasn't judged, so it isn't a refusal.
    if (/error sending request|timed out|connection (reset|refused|closed)/i.test(msg)) throw new Error('Kora could not reach Solana')
    throw new KoraRefused(clean(msg))
  }
  return j.result as T
}

class KoraRefused extends Error {}

/** Kora's errors can name its RPC URL, key and all: never pass one to the browser. */
function clean(msg: string): string {
  return msg.replace(/\s*\(?https?:\/\/[^\s)]+\)?/g, '').replace(/api[-_]?key=\S+/gi, '').trim() || 'Kora refused the transaction'
}

/** Once more after a short rest when Kora's link to Solana dropped. A Solana transaction
 * can only land once, so sending the same signed one again is safe. */
async function koraRetry<T>(method: string, params: Record<string, unknown>): Promise<T> {
  try {
    return await kora<T>(method, params)
  } catch (e) {
    if (e instanceof KoraRefused) throw e
    await new Promise((r) => setTimeout(r, 400))
    return kora<T>(method, params)
  }
}

const TAKER_DELAY_MS = Number(process.env.RELAY_TAKER_DELAY_MS ?? 2_000)
const PER_KEY = Number(process.env.RELAY_PER_KEY ?? 40)
// Rent the fee payer funds, a day: per IP, and for everyone together, which is what keeps
// a crowd of fresh IPs and fresh keys from emptying it. A new trader opens about 0.005 SOL
// of accounts (a trading account, a token account, a faucet claim), then a Swing balance
// of about 0.0016 SOL for each window they trade: the IP budget is a whole game of windows.
const LAMPORTS = 1_000_000_000
const RENT_PER_IP = Number(process.env.RELAY_RENT_PER_IP_SOL ?? 0.1) * LAMPORTS
const RENT_PER_DAY = Number(process.env.RELAY_RENT_PER_DAY_SOL ?? 1) * LAMPORTS
const DAY_MS = 86_400_000

let payer: { address: string; at: number } | null = null

export async function GET(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Live mode only', 404)
  if (limited(req, 'relay-get', 60)) return refuse('Too many requests', 429)
  try {
    if (!payer || Date.now() - payer.at > 300_000) {
      const r = await koraRetry<{ signer_address: string }>('getPayerSigner', {})
      payer = { address: r.signer_address, at: Date.now() }
    }
    return NextResponse.json({ payer: payer.address }, { headers: { 'Cache-Control': 'no-store' } })
  } catch {
    return refuse('The fee relay is offline', 503)
  }
}

const body = z.object({ transaction: z.string().regex(/^[A-Za-z0-9+/=]+$/).max(2_000) })

export async function POST(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Live mode only', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, 'relay', 120)) return refuse('Too many transactions, slow down a little', 429)
  const parsed = body.safeParse(await readBody(req, 4_096))
  if (!parsed.success) return refuse('Invalid request', 400)
  const tx = parsed.data.transaction
  const seen = inspect(tx)
  if (!seen) return refuse('Invalid transaction', 400)
  if (seen.refused) return refuse(seen.refused, 400)
  if (limitedKey('relay', seen.signer, PER_KEY)) return refuse('Too many orders from this account, slow down a little', 429)
  const ip = clientIp(req)
  // The rent check runs alongside the speed bump, so a taker waits no longer for it.
  const [rent] = await Promise.all([
    seen.funds ? rentFunded(tx).catch(() => undefined) : Promise.resolve(0),
    seen.taker && TAKER_DELAY_MS > 0 ? new Promise((r) => setTimeout(r, TAKER_DELAY_MS)) : null,
  ])
  if (rent === undefined) return refuse('The fee relay can’t check this transaction right now. Try again in a moment.', 503)
  const funded = rent ?? 0
  if (funded > 0 && !fits('relay-rent', ip, funded, RENT_PER_IP)) return refuse('This connection has opened all the accounts the fee payer covers today', 429)
  if (funded > 0 && !fits('relay-rent', '*', funded, RENT_PER_DAY)) return refuse('The fee payer has covered all the new accounts it covers today. Try again tomorrow.', 429)
  try {
    const r = await koraRetry<{ signature: string }>('signAndSendTransaction', { transaction: tx })
    if (funded > 0) {
      spend('relay-rent', ip, funded, DAY_MS)
      spend('relay-rent', '*', funded, DAY_MS)
    }
    return NextResponse.json({ signature: r.signature }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    if (e instanceof KoraRefused) return refuse(e.message, 400)
    return refuse('The fee relay is offline', 503)
  }
}
