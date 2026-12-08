// The replay path through the real route handlers: stream and controls, and the
// guards in front of them. No server is started.

import test from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { applyPatch } from '../lib/model/diff'
import type { ViewState } from '../lib/model/types'

process.env.DATA_MODE = 'replay'
process.env.REPLAY_FIXTURE = 'replay-nfl-kc-buf.json'
const SID = 'test-session-0001'
const GAME = 'nfl-2026-12-06-kc-buf'
const ORIGIN = { origin: 'http://localhost:3100', host: 'localhost:3100' }

const post = (path: string, body: unknown, headers: Record<string, string> = ORIGIN) =>
  new NextRequest(`http://localhost:3100${path}`, { method: 'POST', body: JSON.stringify(body), headers })

test('stream, seek, next moment', async () => {
  const stream = await import('../app/api/stream/route')
  const replay = await import('../app/api/replay/route')

  assert.equal((await stream.GET(new NextRequest('http://localhost:3100/api/stream'))).status, 400)
  // Controls need a live session and our own origin.
  assert.equal((await replay.POST(post('/api/replay', { sid: SID, action: 'pause' }))).status, 404)

  const ac = new AbortController()
  const res = await stream.GET(new NextRequest(`http://localhost:3100/api/stream?sid=${SID}&game=${GAME}`, { signal: ac.signal }))
  assert.equal(res.headers.get('content-type'), 'text/event-stream')
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let state: ViewState | null = null
  let buf = ''
  const until = async (ok: (s: ViewState) => boolean) => {
    const end = Date.now() + 5_000
    while (!(state && ok(state))) {
      assert.ok(Date.now() < end, 'timed out waiting for state')
      const { value } = await reader.read()
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (!data) continue
        state = block.startsWith('event: full') ? JSON.parse(data) : applyPatch(state!, JSON.parse(data))
      }
    }
    return state
  }
  const first = await until(() => true)
  assert.equal(first.meta.mode, 'replay')
  assert.ok(Object.keys(first.games).length >= 4)

  const foreign = { origin: 'https://evil.example', host: 'localhost:3100' }
  assert.equal((await replay.POST(post('/api/replay', { sid: SID, action: 'pause' }, foreign))).status, 403)

  assert.equal((await replay.POST(post('/api/replay', { sid: SID, action: 'pause' }))).status, 200)
  await replay.POST(post('/api/replay', { sid: SID, action: 'seek', value: 50_000 }))
  await until((s) => s.games[GAME]!.score!.home === 17)

  // "Next moment" lands just before the touchdown and lets it play out on screen.
  await replay.POST(post('/api/replay', { sid: SID, action: 'speed', value: 2 }))
  await replay.POST(post('/api/replay', { sid: SID, action: 'next' }))
  await until((s) => s.games[GAME]!.score!.home === 23)
  assert.ok(Object.values(state!.events).some((e) => e.kind === 'score' && e.score?.[1] === 23))

  await reader.cancel()
  ac.abort()
})

test('live-only routes are closed in replay mode', async () => {
  const order = await import('../app/api/jupiter/order/route')
  assert.equal((await order.POST(post('/api/jupiter/order', {}))).status, 404)
})
