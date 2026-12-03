import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { hub } from '@/lib/server/hub'
import { TradeError } from '@/lib/replay/engine'
import { limited, readBody, refuse, sameOrigin } from '@/lib/server/request'
import { USDC } from '@/lib/amm/config'

export const runtime = 'nodejs'

// Paper trade inside a replay. No wallet, no chain, no money.
const body = z.object({
  sid: z.string().min(8).max(64),
  marketId: z.string().max(80),
  side: z.enum(['yes', 'no']),
  amountUsd: z.number().positive().max(1_000),
})

export async function POST(req: NextRequest) {
  if (env.mode === 'mock') return refuse('Not in replay mode', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, 'replay-trade', 60)) return refuse('Too many requests', 429)
  const parsed = body.safeParse(await readBody(req))
  if (!parsed.success) return refuse('Invalid request', 400)
  const { sid, marketId, side, amountUsd } = parsed.data
  const session = hub.replay.find(sid)
  if (!session) return refuse('Replay session not found, reload the page', 404)
  try {
    const t = session.engine.buy(marketId, side, BigInt(Math.round(amountUsd * USDC)))
    session.version++
    return NextResponse.json({ ok: true, shares: Number(t.shares) / USDC, totalUsd: Number(t.total) / USDC })
  } catch (e) {
    if (e instanceof TradeError) return refuse(e.message, 409)
    throw e
  }
}
