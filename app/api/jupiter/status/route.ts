import { NextRequest, NextResponse } from 'next/server'
import { orderStatus, JupRefused } from '@/lib/adapters/jupiter'
import { jupiterGuard, refuse } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Where a placed order stands: created, partiallyfilled, filled or failed.

export async function GET(req: NextRequest) {
  const stop = jupiterGuard(req, 'jup-status', 120, false)
  if (stop) return stop
  const id = req.nextUrl.searchParams.get('order') ?? ''
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)) return refuse('Invalid order', 400)
  try {
    const r = await orderStatus(id)
    return NextResponse.json({ status: r.status }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    // Right after sending, Jupiter may not have seen the order yet.
    if (e instanceof JupRefused && (e.status === 404 || e.status === 400)) return NextResponse.json({ status: 'pending' }, { headers: { 'Cache-Control': 'no-store' } })
    if (e instanceof JupRefused) return refuse(e.message, 502)
    throw e
  }
}
