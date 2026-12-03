import { NextRequest } from 'next/server'
import { attach, type Attached } from '@/lib/server/hub'
import { env, isWallet } from '@/lib/server/env'
import { clientIp, readSession, refuse } from '@/lib/server/request'
import { diff, type Fingerprint } from '@/lib/model/diff'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// One stream per open page: a full state first, then only what changed.

const TICK_MS = 250
const HEARTBEAT_MS = 20_000
const MAX_STREAMS = 400
const MAX_PER_IP = 15

const g = globalThis as unknown as { __gamedayStreams?: Map<string, number> }
const open = (g.__gamedayStreams ??= new Map<string, number>())

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams
  const sid = q.get('sid') ?? ''
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(sid)) return refuse('sid required', 400)
  const gameParam = q.get('game')
  const gameId = gameParam && /^[a-z0-9-]{5,60}$/.test(gameParam) ? gameParam : null
  const asked = q.get('wallet')
  const wallet = isWallet(asked) ? asked : env.demoWallet
  const session = readSession(req)

  const ip = clientIp(req)
  const total = [...open.values()].reduce((a, b) => a + b, 0)
  if (total >= MAX_STREAMS || (open.get(ip) ?? 0) >= MAX_PER_IP) return refuse('Too many open streams', 429)

  let attached: Attached
  try {
    attached = attach({
      sid, gameId, wallet,
      walletKind: isWallet(asked) ? (q.get('view') === '1' ? 'viewing' : 'connected') : wallet ? 'demo' : 'none',
      session: session && session.wallet === wallet ? session.token : null,
      replay: q.get('replay') === '1',
    })
  } catch (e) {
    return refuse((e as Error).message, 503)
  }
  open.set(ip, (open.get(ip) ?? 0) + 1)

  const enc = new TextEncoder()
  let timer: ReturnType<typeof setInterval> | null = null
  let beat: ReturnType<typeof setInterval> | null = null
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (timer) clearInterval(timer)
    if (beat) clearInterval(beat)
    attached.release()
    const left = (open.get(ip) ?? 1) - 1
    if (left > 0) open.set(ip, left)
    else open.delete(ip)
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (s: string) => {
        if (closed) return
        try { controller.enqueue(enc.encode(s)) } catch { close() }
      }
      const first = attached.view()
      let fp: Fingerprint = diff(null, first).fingerprint
      let seen = attached.version()
      send(`event: full\ndata: ${JSON.stringify(first)}\n\n`)

      timer = setInterval(() => {
        try {
          const v = attached.version()
          if (v === seen) return
          // A reader that has fallen behind gets one bigger patch later, not a growing queue.
          if ((controller.desiredSize ?? 1) < -64) return
          seen = v
          const d = diff(fp, attached.view())
          fp = d.fingerprint
          if (d.patch) send(`event: patch\ndata: ${JSON.stringify(d.patch)}\n\n`)
        } catch (e) {
          console.error('[stream] tick failed:', (e as Error).message)
        }
      }, TICK_MS)
      beat = setInterval(() => send(': hb\n\n'), HEARTBEAT_MS)
      req.signal.addEventListener('abort', () => {
        close()
        try { controller.close() } catch { /* already closed */ }
      })
    },
    cancel: close,
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}
