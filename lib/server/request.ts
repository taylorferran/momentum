// SERVER-ONLY. Request guards shared by the routes.

import { NextRequest, NextResponse } from 'next/server'
import { env, isWallet } from './env'

export const SESSION_COOKIE = 'gameday_session'

/** State-changing routes take requests from our own pages only. */
export function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get('origin')
  if (!origin) return false
  if (env.publicOrigin) return origin === env.publicOrigin
  try {
    return new URL(origin).host === req.headers.get('host')
  } catch {
    return false
  }
}

export const refuse = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })

/** Mentioned session token from the cookie: `<wallet>.<expiry>.<hmac>`. Mentioned verifies the HMAC. */
export function readSession(req: NextRequest): { token: string; wallet: string } | null {
  const token = req.cookies.get(SESSION_COOKIE)?.value
  if (!token) return null
  const [wallet, exp] = token.split('.')
  if (!isWallet(wallet) || !(Number(exp) * 1000 > Date.now())) return null
  return { token, wallet }
}

export const clientIp = (req: NextRequest) =>
  req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local'

const hits = new Map<string, { n: number; until: number }>()

/** Fixed-window limit per IP and bucket. */
export function limited(req: NextRequest, bucket: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now()
  if (hits.size > 5_000) for (const [k, v] of hits) if (v.until < now) hits.delete(k)
  const key = `${bucket}|${clientIp(req)}`
  const h = hits.get(key)
  if (!h || h.until < now) {
    hits.set(key, { n: 1, until: now + windowMs })
    return false
  }
  return ++h.n > max
}

/** Read a JSON body with a size cap. Null when missing, too large or not JSON. */
export async function readBody(req: NextRequest, maxBytes = 8_192): Promise<unknown> {
  const text = await req.text()
  if (Buffer.byteLength(text) > maxBytes) return null
  try { return JSON.parse(text) } catch { return null }
}

/** Call Mentioned on the viewer's behalf and pass its answer through. */
export async function forward(
  path: string,
  init: { method: 'GET' | 'POST'; token?: string; body?: string },
): Promise<{ status: number; text: string }> {
  try {
    const res = await fetch(`${env.mentionedUrl}${path}`, {
      method: init.method,
      headers: {
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body, cache: 'no-store', signal: AbortSignal.timeout(15_000),
    })
    return { status: res.status, text: await res.text() }
  } catch {
    return { status: 502, text: JSON.stringify({ error: 'Mentioned is not reachable right now' }) }
  }
}

export function passThrough(r: { status: number; text: string }): NextResponse {
  let json: unknown
  // A CDN error page is HTML: never hand it to the browser as if it were an answer.
  try { json = JSON.parse(r.text) } catch { return refuse('Mentioned is busy, try again', 502) }
  return NextResponse.json(json, { status: r.status, headers: { 'Cache-Control': 'no-store' } })
}

const BLOCKED_COUNTRIES = new Set(['US', 'KR'])

/**
 * Jupiter's prediction markets are closed to the US and South Korea. The
 * country comes from the host's edge header (Vercel or Cloudflare); with
 * neither, as when running locally, it is unknown and allowed. A deploy behind
 * anything else must set one of these headers.
 */
export function blockedCountry(req: NextRequest): string | null {
  const c = (req.headers.get('x-vercel-ip-country') ?? req.headers.get('cf-ipcountry') ?? '').toUpperCase()
  return BLOCKED_COUNTRIES.has(c) ? c : null
}

/** Shared checks in front of the Jupiter trading routes. Null when the request may go on. */
export function jupiterGuard(req: NextRequest, bucket: string, max: number, write: boolean): NextResponse | null {
  if (env.mode !== 'live') return refuse('Not in live mode', 404)
  if (write && !sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, bucket, max)) return refuse('Too many requests', 429)
  if (!env.jupKey) return refuse('Polymarket trading needs a Jupiter API key on this server', 503)
  if (blockedCountry(req)) return refuse('Polymarket trading through Jupiter isn’t available in your country', 451)
  return null
}
