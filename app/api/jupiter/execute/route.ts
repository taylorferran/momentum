import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { isWallet } from '@/lib/server/env'
import { hub } from '@/lib/server/hub'
import { executeOrder, JupRefused } from '@/lib/adapters/jupiter'
import { jupiterGuard, readBody, refuse } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Hands a signed order to Jupiter, which checks it against the build's context
// and sends it.

const body = z.object({
  wallet: z.string().refine(isWallet),
  signedTransaction: z.string().regex(/^[A-Za-z0-9+/=]+$/).max(4_000),
  context: z.record(z.string(), z.unknown()).nullable(),
})

export async function POST(req: NextRequest) {
  const stop = jupiterGuard(req, 'jup-execute', 30, true)
  if (stop) return stop
  const parsed = body.safeParse(await readBody(req, 16_384))
  if (!parsed.success) return refuse('Invalid request', 400)
  try {
    const r = await executeOrder(parsed.data.signedTransaction, parsed.data.context)
    if (r.status === 'Success') hub.live.nudgeWallet(parsed.data.wallet)
    return NextResponse.json({ ok: r.status === 'Success', signature: r.signature ?? null, error: r.error ?? null }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    if (e instanceof JupRefused) return refuse(e.message, e.status >= 500 ? 502 : 400)
    throw e
  }
}
