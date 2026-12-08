// Polymarket trading through Jupiter: the routes' guards, what they ask Jupiter
// for, and how its answers come back. Jupiter is faked; nothing is sent.

import test from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'

process.env.DATA_MODE = 'live'
process.env.JUP_API_KEY = 'test-key'
process.env.JUP_API_URL = 'https://jup.test/prediction/v1'

const WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'
const POSITION = 'Bv2hD7ZcQbJ8nU1mGkQ3yUo3nVvZb6c5Q9a1R3xXyZ7p'
const ORIGIN = { origin: 'http://localhost:3100', host: 'localhost:3100' }

const calls: { url: string; method: string; body: unknown; key: string | null }[] = []
let answer: { status: number; json: unknown } = { status: 200, json: {} }
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  if (!url.startsWith('https://jup.test/')) return realFetch(input, init)
  const headers = new Headers(init?.headers)
  calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined, key: headers.get('x-api-key') })
  return new Response(JSON.stringify(answer.json), { status: answer.status, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

const req = (path: string, method: string, body?: unknown, headers: Record<string, string> = ORIGIN) =>
  new NextRequest(`http://localhost:3100${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers })

const BUILT = {
  transaction: 'AQAB', txMeta: { blockhash: 'x', lastValidBlockHeight: 1 }, externalOrderId: null,
  execution: { endpoint: '/api/v1/execute', context: { type: 'create_order', id: 'c1' } },
  order: {
    orderPubkey: POSITION, positionPubkey: POSITION, contractsDecimal: '9.615384',
    orderCostUsd: '4950000', estimatedTotalFeeUsd: '50000', payoutUsd: '9615384', maxBuyPriceUsd: '530000', minSellPriceUsd: null,
  },
}

test('an order is built by Jupiter for this wallet, in dollars', async () => {
  const order = await import('../app/api/jupiter/order/route')
  answer = { status: 200, json: BUILT }
  const res = await order.POST(req('/api/jupiter/order', 'POST', { wallet: WALLET, marketId: 'polymarket:POLY-7166321-0', side: 'no', amountUsd: 5 }))
  assert.equal(res.status, 200)
  const b = await res.json()
  assert.deepEqual(calls.at(-1), {
    url: 'https://jup.test/prediction/v1/orders', method: 'POST', key: 'test-key',
    body: { ownerPubkey: WALLET, marketId: 'POLY-7166321-0', isYes: false, isBuy: true, depositAmount: '5000000', depositMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  })
  assert.equal(b.transaction, 'AQAB')
  assert.deepEqual(b.context, { type: 'create_order', id: 'c1' })
  assert.equal(b.costUsd, 4.95)
  assert.equal(b.feeUsd, 0.05)
  assert.equal(b.limitUsd, 0.53)
  assert.equal(b.contracts, 9.615384)

  // A sale closes the whole position.
  await order.POST(req('/api/jupiter/order', 'POST', { wallet: WALLET, positionId: `polymarket:${POSITION}` }))
  assert.equal(calls.at(-1)!.method, 'DELETE')
  assert.equal(calls.at(-1)!.url, `https://jup.test/prediction/v1/positions/${POSITION}`)

  // Jupiter's own reason comes back as it said it.
  answer = { status: 400, json: { type: 'invalid_request_error', message: 'Insufficient funds', code: 'INSUFFICIENT_FUNDS' } }
  const poor = await order.POST(req('/api/jupiter/order', 'POST', { wallet: WALLET, marketId: 'polymarket:POLY-1-0', side: 'yes', amountUsd: 5 }))
  assert.equal(poor.status, 400)
  assert.equal((await poor.json()).error, 'Insufficient funds')
})

test('orders are refused from other sites, blocked countries, and for anything malformed', async () => {
  const order = await import('../app/api/jupiter/order/route')
  const before = calls.length
  const ok = { wallet: WALLET, marketId: 'polymarket:POLY-1-0', side: 'yes', amountUsd: 5 }
  assert.equal((await order.POST(req('/api/jupiter/order', 'POST', ok, { origin: 'https://evil.example', host: 'localhost:3100' }))).status, 403)
  assert.equal((await order.POST(req('/api/jupiter/order', 'POST', ok, { ...ORIGIN, 'x-vercel-ip-country': 'US' }))).status, 451)
  assert.equal((await order.POST(req('/api/jupiter/order', 'POST', ok, { ...ORIGIN, 'cf-ipcountry': 'KR' }))).status, 451)
  for (const bad of [
    { ...ok, amountUsd: 4.99 },
    { ...ok, marketId: 'kalshi:KXNFLGAME-1' },
    { ...ok, wallet: 'nope' },
    { wallet: WALLET, positionId: 'world:abc' },
  ]) assert.equal((await order.POST(req('/api/jupiter/order', 'POST', bad))).status, 400, JSON.stringify(bad))
  assert.equal(calls.length, before, 'nothing refused reached Jupiter')
})

test('a signed order goes to Jupiter with its context, and its fill is followed', async () => {
  const execute = await import('../app/api/jupiter/execute/route')
  const status = await import('../app/api/jupiter/status/route')
  answer = { status: 200, json: { status: 'Failed', signature: null, error: 'Blockhash not found' } }
  const res = await execute.POST(req('/api/jupiter/execute', 'POST', { wallet: WALLET, signedTransaction: 'AQAB', context: { type: 'create_order' } }))
  assert.deepEqual(await res.json(), { ok: false, signature: null, error: 'Blockhash not found' })
  assert.deepEqual(calls.at(-1)!.body, { signedTransaction: 'AQAB', context: { type: 'create_order' } })

  answer = { status: 200, json: { status: 'filled' } }
  assert.deepEqual(await (await status.GET(req(`/api/jupiter/status?order=${POSITION}`, 'GET', undefined, {}))).json(), { status: 'filled' })
  // Right after sending, Jupiter may not know the order yet.
  answer = { status: 404, json: { message: 'no order history found' } }
  assert.deepEqual(await (await status.GET(req(`/api/jupiter/status?order=${POSITION}`, 'GET', undefined, {}))).json(), { status: 'pending' })
  assert.equal((await status.GET(req('/api/jupiter/status?order=../../x', 'GET', undefined, {}))).status, 400)
})

test('a sale says what it brings in, worked out when Jupiter names no proceeds', async () => {
  const { saleEstimate } = await import('../lib/client/jupiter')
  const built = { transaction: 'x', context: null, orderPubkey: null, contracts: 8.69, costUsd: 0, feeUsd: 0.2, payoutUsd: null, limitUsd: 0.41 }
  const get = saleEstimate(built, { contracts: 8.69, markPriceUsd: 0.54 })
  assert.equal(get.about!.toFixed(2), '4.49')
  assert.equal(get.atLeast!.toFixed(2), '3.36')
  assert.deepEqual(saleEstimate({ ...built, limitUsd: null }, { contracts: 8.69, markPriceUsd: null }), { about: null, atLeast: null })
})
