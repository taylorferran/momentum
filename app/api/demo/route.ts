import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { hub } from '@/lib/server/hub'
import { limited, readBody, refuse, sameOrigin } from '@/lib/server/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// The demo market's buttons (/demo-market): passed to the bot, which owns the demo game
// (lib/server/demo.ts), then the hub reads the bot again so every page sees it at once.

const body = z.object({
  action: z.enum(['start', 'score', 'end', 'new']),
  side: z.enum(['home', 'away']).optional(),
})

export async function POST(req: NextRequest) {
  if (env.mode !== 'live') return refuse('Live mode only', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, 'demo', 30)) return refuse('Too many requests, slow down a little', 429)
  const parsed = body.safeParse(await readBody(req))
  if (!parsed.success || (parsed.data.action === 'score' && !parsed.data.side)) return refuse('Invalid request', 400)
  const { action, side } = parsed.data
  const url = process.env.BOT_URL ?? 'http://127.0.0.1:3101'
  const key = process.env.DEMO_KEY
  let r: Response
  try {
    r = await fetch(`${url}/demo/${action}${side ? `?side=${side}` : ''}`, {
      method: 'POST', headers: key ? { 'x-demo-key': key } : {}, signal: AbortSignal.timeout(15_000), cache: 'no-store',
    })
  } catch {
    return refuse('The market maker is offline, so the demo can’t change right now', 503)
  }
  const out = z.object({ ok: z.boolean().optional(), error: z.string().optional() }).safeParse(await r.json().catch(() => null))
  if (!r.ok || !out.success || out.data.error) return refuse(out.success && out.data.error ? out.data.error : 'The demo refused that', r.ok ? 400 : r.status)
  await hub.live.pokeDemo()
  return NextResponse.json({ ok: true })
}
