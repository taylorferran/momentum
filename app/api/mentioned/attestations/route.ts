import { NextRequest } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { forward, limited, passThrough, readBody, readSession, refuse, sameOrigin } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Mentioned's trading integrity confirmation, for the signed-in wallet.

const marketId = z.string().regex(/^\d{1,20}$/)

export async function GET(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Not in live mode', 404)
  if (limited(req, 'attest', 60)) return refuse('Too many requests', 429)
  const s = readSession(req)
  if (!s) return refuse('Sign in first', 401)
  const id = marketId.safeParse(req.nextUrl.searchParams.get('marketId'))
  if (!id.success) return refuse('Invalid market', 400)
  return passThrough(await forward(`/api/attestations?kind=amm&marketId=${id.data}`, { method: 'GET', token: s.token }))
}

export async function POST(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Not in live mode', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, 'attest', 60)) return refuse('Too many requests', 429)
  const s = readSession(req)
  if (!s) return refuse('Sign in first', 401)
  const parsed = z.object({ marketId, variant: z.enum(['full', 'compact']) }).safeParse(await readBody(req))
  if (!parsed.success) return refuse('Invalid request', 400)
  return passThrough(await forward('/api/attestations', {
    method: 'POST', token: s.token, body: JSON.stringify({ kind: 'amm', ...parsed.data }),
  }))
}
