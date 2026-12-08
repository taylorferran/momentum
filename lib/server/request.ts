// SERVER-ONLY. Request guards shared by the routes.

import { NextRequest, NextResponse } from 'next/server'
import { env } from './env'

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

/** The same fixed window, keyed by something other than the IP (a signing key). */
export function limitedKey(bucket: string, key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now()
  const k = `${bucket}|key:${key}`
  const h = hits.get(k)
  if (!h || h.until < now) {
    hits.set(k, { n: 1, until: now + windowMs })
    return false
  }
  return ++h.n > max
}

/**
 * An amount spent per key in a fixed window (lamports of rent, say): true when `amount`
 * fits under `max` with what was spent already. `spend` records it once it happened.
 */
const spent = new Map<string, { n: number; until: number }>()
export function fits(bucket: string, key: string, amount: number, max: number): boolean {
  const h = spent.get(`${bucket}|${key}`)
  return (h && h.until >= Date.now() ? h.n : 0) + amount <= max
}
export function spend(bucket: string, key: string, amount: number, windowMs: number): void {
  const now = Date.now()
  if (spent.size > 5_000) for (const [k, v] of spent) if (v.until < now) spent.delete(k)
  const k = `${bucket}|${key}`
  const h = spent.get(k)
  if (!h || h.until < now) spent.set(k, { n: amount, until: now + windowMs })
  else h.n += amount
}

/** Read a JSON body with a size cap. Null when missing, too large or not JSON. */
export async function readBody(req: NextRequest, maxBytes = 8_192): Promise<unknown> {
  const text = await req.text()
  if (Buffer.byteLength(text) > maxBytes) return null
  try { return JSON.parse(text) } catch { return null }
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
