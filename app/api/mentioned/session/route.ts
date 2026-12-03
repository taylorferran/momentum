import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { forward, limited, readBody, readSession, refuse, sameOrigin, SESSION_COOKIE } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Sign in to Mentioned with a wallet signature. The token Mentioned issues stays
// in an httpOnly cookie on this origin; the page never sees it.

const body = z.object({ wallet: z.string().min(32).max(44), signature: z.string().max(200), message: z.string().max(200) })
const answer = z.looseObject({ wallet: z.string(), sessionToken: z.string() })

export async function GET(req: NextRequest) {
  return NextResponse.json({ wallet: readSession(req)?.wallet ?? null }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Sign in is only used in live mode', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, 'session', 20)) return refuse('Too many sign-in attempts', 429)
  const parsed = body.safeParse(await readBody(req))
  if (!parsed.success) return refuse('Invalid request', 400)

  const r = await forward('/api/auth/sign-in', {
    method: 'POST',
    // 'phantom' is Mentioned's name for "an Ed25519 signature from any external
    // wallet"; 'mobile' returns the token in the body for non-browser callers.
    body: JSON.stringify({ type: 'phantom', client: 'mobile', ...parsed.data }),
  })
  let json: unknown = null
  try { json = JSON.parse(r.text) } catch { /* handled below */ }
  const ok = answer.safeParse(json)
  if (r.status !== 200 || !ok.success || ok.data.wallet !== parsed.data.wallet) {
    const error = (json as { error?: unknown } | null)?.error
    return refuse(typeof error === 'string' ? error : 'Sign in failed', r.status >= 400 ? r.status : 502)
  }
  const res = NextResponse.json({ wallet: ok.data.wallet })
  res.cookies.set(SESSION_COOKIE, ok.data.sessionToken, {
    httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 7 * 24 * 3600,
  })
  return res
}

export async function DELETE(req: NextRequest) {
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  const res = NextResponse.json({ ok: true })
  res.cookies.set(SESSION_COOKIE, '', { path: '/', maxAge: 0 })
  return res
}
