import { NextRequest } from 'next/server'
import { env } from '@/lib/server/env'
import { hub } from '@/lib/server/hub'
import { forward, limited, passThrough, readBody, readSession, refuse, sameOrigin } from '@/lib/server/request'

export const runtime = 'nodejs'

// Everything a trade needs from Solana goes through Mentioned's own paid RPC
// proxy, so its attestation check on sendTransaction applies here unchanged and
// no RPC key is needed. Signed-in viewers only.

const ALLOWED = new Set([
  'getAccountInfo', 'getBalance', 'getTokenAccountBalance', 'getLatestBlockhash',
  'simulateTransaction', 'sendTransaction', 'getSignatureStatuses',
])

export async function POST(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Not in live mode', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  const s = readSession(req)
  if (!s) return refuse('Sign in first', 401)
  if (limited(req, 'rpc', 180)) return refuse('Too many requests', 429)
  const body = (await readBody(req, 16_384)) as { method?: unknown } | null
  if (!body || Array.isArray(body) || typeof body.method !== 'string' || !ALLOWED.has(body.method)) {
    return refuse('Method not allowed', 403)
  }
  const r = await forward('/api/paid-rpc', { method: 'POST', token: s.token, body: JSON.stringify(body) })
  if (body.method === 'sendTransaction' && r.status === 200) hub.live.nudgeWallet(s.wallet)
  return passThrough(r)
}
