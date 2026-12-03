import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { limited, readBody, refuse, sameOrigin } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// The fee relay: hands a transaction the trader (or their one-tap key) has signed to
// Kora, which checks it touches only Momentum's programs, adds the fee payer's
// signature and sends it. GET gives the fee payer's address to build with. Kora's
// URL stays on the server (KORA_URL); the browser only ever talks to this route.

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
  if (j.error) throw new KoraRefused(j.error.message ?? 'Kora refused the transaction')
  return j.result as T
}

class KoraRefused extends Error {}

let payer: { address: string; at: number } | null = null

export async function GET(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Live mode only', 404)
  if (limited(req, 'relay-get', 60)) return refuse('Too many requests', 429)
  try {
    if (!payer || Date.now() - payer.at > 300_000) {
      const r = await kora<{ signer_address: string }>('getPayerSigner')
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
  try {
    const r = await kora<{ signature: string }>('signAndSendTransaction', { transaction: parsed.data.transaction })
    return NextResponse.json({ signature: r.signature }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    if (e instanceof KoraRefused) return refuse(e.message, 400)
    return refuse('The fee relay is offline', 503)
  }
}
