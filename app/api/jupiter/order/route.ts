import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { isWallet } from '@/lib/server/env'
import { buildBuy, buildClose, JupRefused } from '@/lib/adapters/jupiter'
import { jupiterGuard, readBody, refuse } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Builds a Polymarket order through Jupiter as an unsigned transaction. The
// wallet signs it in the browser; nothing moves until it does.

const wallet = z.string().refine(isWallet)
const body = z.union([
  z.object({
    wallet,
    marketId: z.string().regex(/^polymarket:POLY-[\w-]{1,60}$/),
    side: z.enum(['yes', 'no']),
    amountUsd: z.number().min(5).max(10_000),
  }),
  z.object({ wallet, positionId: z.string().regex(/^polymarket:[1-9A-HJ-NP-Za-km-z]{32,44}$/) }),
])

export async function POST(req: NextRequest) {
  const stop = jupiterGuard(req, 'jup-order', 30, true)
  if (stop) return stop
  const parsed = body.safeParse(await readBody(req))
  if (!parsed.success) return refuse('Invalid request', 400)
  const b = parsed.data
  try {
    const built = 'positionId' in b
      ? await buildClose(b.wallet, b.positionId.slice('polymarket:'.length))
      : await buildBuy(b.wallet, b.marketId.slice('polymarket:'.length), b.side === 'yes', Math.round(b.amountUsd * 1e6))
    return NextResponse.json(built, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    if (e instanceof JupRefused) return refuse(e.message, e.status >= 500 ? 502 : 400)
    throw e
  }
}
