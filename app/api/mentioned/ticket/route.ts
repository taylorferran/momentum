import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { forward, limited, readSession, refuse } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// What the trade sheet needs the moment before signing: the market account's
// raw bytes, and what this wallet has already put on each word and side.

const snapshot = z.looseObject({ account: z.string().nullable() })
const spendShape = z.looseObject({ spend: z.record(z.string(), z.number()) })

export async function GET(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Not in live mode', 404)
  if (limited(req, 'ticket', 60)) return refuse('Too many requests', 429)
  const s = readSession(req)
  if (!s) return refuse('Sign in first', 401)
  const id = req.nextUrl.searchParams.get('marketId') ?? ''
  if (!/^\d{1,20}$/.test(id)) return refuse('Invalid market', 400)
  const [m, w] = await Promise.all([
    forward(`/api/paid-markets/market/${id}`, { method: 'GET', token: s.token }),
    forward(`/api/paid-markets/user-word-spend?wallet=${s.wallet}&id=${id}`, { method: 'GET', token: s.token }),
  ])
  try {
    const market = snapshot.parse(JSON.parse(m.text))
    const spend = spendShape.parse(JSON.parse(w.text))
    if (m.status !== 200 || w.status !== 200 || !market.account) throw new Error()
    return NextResponse.json({ account: market.account, spend: spend.spend }, { headers: { 'Cache-Control': 'no-store' } })
  } catch {
    return refuse('Could not load this market, try again', 502)
  }
}
