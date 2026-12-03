import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { env } from '@/lib/server/env'
import { hub } from '@/lib/server/hub'
import { limited, readBody, refuse, sameOrigin } from '@/lib/server/request'

export const runtime = 'nodejs'

const body = z.object({
  sid: z.string().min(8).max(64),
  action: z.enum(['play', 'pause', 'restart', 'next', 'seek', 'speed']),
  value: z.number().finite().optional(),
})

export async function POST(req: NextRequest) {
  if (env.mode === 'mock') return refuse('Not in replay mode', 404)
  if (!sameOrigin(req)) return refuse('Forbidden', 403)
  if (limited(req, 'replay', 240)) return refuse('Too many requests', 429)
  const parsed = body.safeParse(await readBody(req))
  if (!parsed.success) return refuse('Invalid request', 400)
  const session = hub.replay.find(parsed.data.sid)
  if (!session) return refuse('Replay session not found, reload the page', 404)
  session.control(parsed.data.action, parsed.data.value)
  return NextResponse.json({ ok: true, replay: session.status() })
}
