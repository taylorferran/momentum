// The replay path through the real route handlers: stream, controls, paper
// trade, and the guards in front of them. No server is started.

import test from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { applyPatch } from '../lib/model/diff'
import type { ViewState } from '../lib/model/types'

process.env.DATA_MODE = 'replay'
process.env.REPLAY_FIXTURE = 'replay-nfl-kc-buf.json'
// The paper trade below buys a Mentioned word, so Mentioned is on here.
process.env.SHOW_MENTIONED = 'true'
const SID = 'test-session-0001'
const GAME = 'nfl-2026-12-06-kc-buf'
const ORIGIN = { origin: 'http://localhost:3100', host: 'localhost:3100' }

const post = (path: string, body: unknown, headers: Record<string, string> = ORIGIN) =>
  new NextRequest(`http://localhost:3100${path}`, { method: 'POST', body: JSON.stringify(body), headers })

test('stream, seek, paper trade, lock', async () => {
  const stream = await import('../app/api/stream/route')
  const replay = await import('../app/api/replay/route')
  const trade = await import('../app/api/replay/trade/route')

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
  assert.equal((await trade.POST(post('/api/replay/trade', { sid: SID, marketId: 'x', side: 'yes', amountUsd: 5 }, {}))).status, 403)

  assert.equal((await replay.POST(post('/api/replay', { sid: SID, action: 'pause' }))).status, 200)
  await replay.POST(post('/api/replay', { sid: SID, action: 'seek', value: 80_000 }))
  const word = Object.values(first.markets).find((m) => m.title === 'Playoffs')!
  assert.equal((await trade.POST(post('/api/replay/trade', { sid: SID, marketId: word.id, side: 'yes', amountUsd: 99 }))).status, 409)
  const bought = await trade.POST(post('/api/replay/trade', { sid: SID, marketId: word.id, side: 'yes', amountUsd: 5 }))
  assert.equal(bought.status, 200)
  await until((s) => Object.values(s.positions).some((p) => p.marketId === word.id))
  assert.equal(state!.words[word.id]!.status, 'waiting')

  // "Next moment" lands just before the lock and lets it play out on screen.
  await replay.POST(post('/api/replay', { sid: SID, action: 'next' }))
  await replay.POST(post('/api/replay', { sid: SID, action: 'speed', value: 2 }))
  await replay.POST(post('/api/replay', { sid: SID, action: 'next' }))
  await until((s) => s.words[word.id]!.status === 'locked')
  const p = Object.values(state!.positions).find((x) => x.marketId === word.id)!
  assert.equal(p.status, 'locked')
  assert.match(p.lockSnippet!, /playoffs/)

  await reader.cancel()
  ac.abort()
})

test('live-only routes are closed in replay mode', async () => {
  const rpc = await import('../app/api/mentioned/rpc/route')
  const session = await import('../app/api/mentioned/session/route')
  assert.equal((await rpc.POST(post('/api/mentioned/rpc', { method: 'sendTransaction' }))).status, 404)
  assert.equal((await session.POST(post('/api/mentioned/session', {}))).status, 404)
})
