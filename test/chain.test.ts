// The devnet integration's pure parts: addresses, the IDL coder, the order book
// and spline layout, and chain state read into the account the screens draw.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { address, getAddressEncoder, type Address } from '@solana/kit'
import { CODERS, GUSDC_MINT, pda, PDAS, PROGRAMS } from '../lib/chain/programs'
import { decode, decodeBook, perpsLevels, type SplinesAcct, type TraderAcct } from '../lib/chain/accounts'
import { chainAccount, chainBook, chainFeeds, chainQuote, emptyLedger } from '../lib/chain/view'
import type { ChainGame, PerpsSide } from '../lib/chain/game'
import type { FeedSet } from '../lib/sim/feed'

const A = (n: number) => address(['11111111111111111111111111111112', 'So11111111111111111111111111111111111111112', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', 'SysvarRent111111111111111111111111111111111', 'SysvarC1ock11111111111111111111111111111111'][n]!)

test('the derived addresses are the ones recorded in contracts/deployments.md', async () => {
  assert.equal(await pda(PROGRAMS.gusdc, ['mint']), GUSDC_MINT)
  assert.equal(await PDAS.gusdcConfig(), '2uCy25bGvZEK85wabo9ipwAF2sHV7kSUopm3oEpnXw34')
  assert.equal(await PDAS.feedConfig(), 'ALfyehUqpg7UKUCBckpe4mTH8WHtoTnjusBXtQ41rYk6')
  assert.equal(await PDAS.swingConfig(), 'BxymbkcmuV9dHz3GwvU3opMtQhQESPXDakWRVqLaeX5H')
  assert.equal(await PDAS.perpsConfig(), '6UmjDjKrvNzwDKBQK2paB9n3wQX3x1NYMWH8EEWk8ZBP')
  assert.equal(await PDAS.perpsVault(), 'BCW1NU29y2iLwkzmBCHrzUww9iD29GF5P7tqnMr2wTs9')
})

const zeroCond = { id: 0, active: false, market: A(0), trigger: 0, trigger_price_ppm: 0, param_a: 0, param_b: 0, play_seq_at: 0, score_home_at: 0, score_away_at: 0, buy: false, lots: 0n, slippage_ppm: 0, reduce_only: false }
const zeroPos = { market: A(0), lots: 0n, quote: 0n, funding_snapshot: 0n, bid_lots: 0n, ask_lots: 0n, last_mark_ppm: 0 }

function trader(over: Partial<TraderAcct>): Uint8Array {
  const t = {
    authority: A(1), position_authority: A(1), portfolio: 0, subaccount: 0, bump: 255, collateral: 0n, covered: false, has_spline: false,
    positions: Array.from({ length: 8 }, () => zeroPos), conditionals: Array.from({ length: 8 }, () => zeroCond), next_conditional_id: 0, ...over,
  }
  const body = CODERS.perps.encodeType({ defined: { name: 'Trader' } }, t)
  const disc = CODERS.perps.idl.accounts!.find((a) => a.name === 'Trader')!.discriminator
  return Uint8Array.from([...disc, ...body])
}

test('the IDL coder: instruction data starts with the discriminator, and an account reads back as written', () => {
  const data = CODERS.perps.encodeIx('place_order', { args: { side: 'Sell', price_ticks: 547, lots: 10_000n, kind: 'ImmediateOrCancel', reduce_only: true, min_fill_lots: 0n, last_valid_slot: 0n, match_limit: 0, self_trade: 'DecrementTake' } })
  assert.deepEqual([...data.subarray(0, 8)], CODERS.perps.instruction('place_order').discriminator)
  // side 1, price u32, lots u64, kind 2 (ImmediateOrCancel), reduce 1, min u64, slot u64, limit u32, mode 2
  assert.equal(data.length, 8 + 1 + 4 + 8 + 1 + 1 + 8 + 8 + 4 + 1)
  assert.equal(data[8], 1)
  assert.equal(data[8 + 1 + 4 + 8], 2)
  // An enum with fields: TakeProfit { price_ppm }.
  const c = CODERS.perps.encodeIx('place_conditional', { args: { trigger: { TakeProfit: { price_ppm: 990_000 } }, side: 'Buy', lots: 0n, slippage_ppm: 0, reduce_only: true } })
  assert.equal(c[8], 0)
  assert.equal(new DataView(c.buffer).getUint32(9, true), 990_000)

  const t = decode.trader(trader({ collateral: -5n, positions: [{ ...zeroPos, market: A(2), lots: -250n, quote: 1_367_500n }, ...Array.from({ length: 7 }, () => zeroPos)] }))
  assert.ok(t)
  assert.equal(t.collateral, -5n)
  assert.equal(t.positions[0]!.market, A(2))
  assert.equal(t.positions[0]!.lots, -250n)
  assert.equal(decode.perpMarket(trader({})), null, 'another account type is refused')
})

function book(bids: { price: number; lots: number; owner: Address; slot?: number }[], asks: typeof bids, capacity = 4): Uint8Array {
  const b = new Uint8Array(72 + capacity * 2 * 64)
  const v = new DataView(b.buffer)
  v.setBigUint64(0, 0x3130_4b4f_4f42_4447n, true)
  v.setUint32(40, capacity, true); v.setUint32(44, bids.length, true); v.setUint32(48, asks.length, true)
  const enc = getAddressEncoder()
  const put = (base: number, list: typeof bids) => list.forEach((o, i) => {
    const at = base + i * 64
    b.set(enc.encode(o.owner) as Uint8Array, at)
    v.setBigUint64(at + 32, BigInt(i + 1), true); v.setBigUint64(at + 40, BigInt(o.lots), true); v.setBigUint64(at + 48, BigInt(o.slot ?? 0), true); v.setUint32(at + 56, o.price, true)
  })
  put(72, bids); put(72 + capacity * 64, asks)
  return b
}

test('the order book reads best first and leaves out expired orders', () => {
  // Stored worst first: the best order is the last of its count.
  const bk = decodeBook(book([{ price: 495, lots: 100, owner: A(1) }, { price: 498, lots: 50, owner: A(2), slot: 10 }], [{ price: 510, lots: 70, owner: A(1) }, { price: 505, lots: 30, owner: A(1) }]), 20)
  assert.ok(bk)
  assert.deepEqual(bk.bids.map((o) => o.price), [495], 'the 498 bid expired at slot 10')
  assert.deepEqual(bk.asks.map((o) => o.price), [505, 510])
  assert.equal(decodeBook(new Uint8Array(100)), null)
})

const region = (start: number, end: number, density: number, filled = 0, life = 0, created = 0) => ({ start, end, density: BigInt(density), filled: BigInt(filled), hidden_take: 0n, lifespan_slots: BigInt(life), created_slot: BigInt(created) })
const spline = (over: Partial<SplinesAcct['splines'][number]>): SplinesAcct['splines'][number] => ({
  owner: A(3), max_long_lots: 1_000n, max_short_lots: 1_000n, mid_ticks: 500, n_bid: 0, n_ask: 0, active: 1, trigger_rates: [0, 0, 0, 0], bids: [], asks: [], ...over,
})

test('a spline fills from the inside out, expires, and stops at what its owner may still hold', () => {
  const sp = spline({ n_bid: 1, n_ask: 2, bids: [region(2, 5, 100, 150)], asks: [region(2, 4, 100), region(4, 6, 100, 0, 10, 0)], max_long_lots: 120n })
  const lv = perpsLevels(null, { market: A(0), splines: [sp] }, new Map([[A(3) as string, 0n]]), 50)
  // Bids: tick 2 used up, 50 left at tick 3, then the 120-lot long cap stops it at 70 of tick 4's 100.
  assert.deepEqual(lv.bids.map((l) => [l.price, l.size]), [[0.497, 0.5], [0.496, 0.7]])
  // Asks: the second region expired at slot 10.
  assert.deepEqual(lv.asks.map((l) => [l.price, l.size]), [[0.502, 1], [0.503, 1]])
  // A house already long 100 lots may buy only 20 more.
  const fuller = perpsLevels(null, { market: A(0), splines: [sp] }, new Map([[A(3) as string, 100n]]), 50)
  assert.equal(fuller.bids.reduce((s, l) => s + l.size, 0), 0.2)
  assert.ok(lv.owners.has(A(3)))
})

test('chain state reads into the account the Perps and Swing screens draw', () => {
  const market = A(4), feedAddr = A(5)
  const side: PerpsSide = {
    addrs: { result: 'home', outcome: 0, feed: feedAddr, market, splines: A(0) },
    feed: { status: 0, price_ppm: 550_000, twap_ppm: 548_000, spread_ppm: 10_000, publish_ts: 100n, play_seq: 2, final_ppm: 0, period: 1 } as never,
    market: { book: A(0), splines: A(0), status: 0, mark_ppm: 550_000 } as never,
    book: { market, capacity: 4, lastTrade: 0, bids: [{ owner: A(1), id: 7n, lots: 300n, lastValidSlot: 0n, price: 520, tag: 0 }], asks: [] },
    splines: null, levels: { bids: [{ price: 0.548, size: 10, total: 10 }], asks: [{ price: 0.552, size: 10, total: 10 }] }, makers: [], owners: new Map(),
  }
  const cross = decode.trader(trader({
    collateral: 250_000_000n,
    positions: [{ ...zeroPos, market, lots: 10_000n, quote: 50_000_000n }, ...Array.from({ length: 7 }, () => zeroPos)],
    conditionals: [{ ...zeroCond, id: 3, active: true, market, trigger: 1, trigger_price_ppm: 700_000, reduce_only: true }, { ...zeroCond, id: 4, active: true, market, trigger: 3, buy: true, lots: 500n }, ...Array.from({ length: 6 }, () => zeroCond)],
  }))!
  const cg: ChainGame = { slot: 1, now: 1000, sides: [side], windows: [], holder: { wallet: A(1), usdc: 40, sol: 1, cross: { addr: A(1), acct: cross }, isolated: [] } }
  const fs = { feeds: [], share: null as never, plays: [], playSeq: 0, now: 1000, twapS: 60, windowS: 300 } as FeedSet
  const a = chainAccount(cg, fs, emptyLedger())
  assert.equal(a.cash, 250)
  assert.equal(a.cross.length, 1)
  assert.equal(a.cross[0]!.size, 100)
  assert.equal(a.cross[0]!.entry, 0.5)
  assert.equal(a.cross[0]!.tp, 0.7)
  assert.equal(a.orders[0]!.price, 0.52)
  assert.equal(a.orders[0]!.size, 3)
  assert.deepEqual(a.triggers[0]!.on, { kind: 'homeScores' })
  assert.deepEqual(a.triggers[0]!.do, { kind: 'open', side: 'long', size: 5 })
  const b = chainBook(cg, 'home', null)
  assert.equal(b.paused, false)
  assert.equal(b.asks[0]!.price, 0.552)
  // A window that isn't on chain yet can't be bought.
  const q = chainQuote(cg, { fs, twap: () => null }, { key: 'home:900', result: 'home', start: 900, end: 1200 }, 0.002)
  assert.equal(q.paused, true)
})

test('the share’s Feed has no Perps market, still reads Live, and settles at 0.5 on a draw', async () => {
  const id = 'epl-2026-12-06-che-liv'
  assert.notEqual(await PDAS.feed(id, 3), await PDAS.feed(id, 2), 'the share is its own Feed')
  const base = { result: 'share' as const, label: 'Chelsea v Liverpool', short: 'CHE', price: 0.4, twap: 0.4, spread: 0.01, venues: [], status: 'live' as const, reason: null, final: null, line: [] }
  const fs = { feeds: [], share: base, plays: [], playSeq: 0, now: 1000, twapS: 60, windowS: 300 } as FeedSet
  const side = (feed: object): PerpsSide => ({
    addrs: { result: 'share', outcome: 3, feed: A(4), market: A(5), splines: A(0) }, feed: feed as never, market: null, book: null, splines: null,
    levels: { bids: [], asks: [] }, makers: [], owners: new Map(),
  })
  const cg = (feed: object): ChainGame => ({ slot: 1, now: 1000, sides: [side(feed)], windows: [], holder: null })
  const live = chainFeeds(fs, cg({ status: 0, price_ppm: 412_000, twap_ppm: 410_000, spread_ppm: 5_000, publish_ts: 980n, play_seq: 1, final_ppm: 0 })).share
  assert.equal(live.status, 'live', 'no Perps market is needed')
  assert.equal(live.price, 0.412)
  const quiet = chainFeeds(fs, cg({ status: 0, price_ppm: 412_000, twap_ppm: 410_000, spread_ppm: 5_000, publish_ts: 900n, play_seq: 1, final_ppm: 0 })).share
  assert.equal(quiet.status, 'halted', 'no publish for over a minute: the market maker is offline')
  assert.match(quiet.reason ?? '', /offline/)
  const drawn = chainFeeds(fs, cg({ status: 2, price_ppm: 500_000, twap_ppm: 500_000, spread_ppm: 0, publish_ts: 900n, play_seq: 2, final_ppm: 500_000 })).share
  assert.equal(drawn.final, 0.5)
  assert.equal(drawn.price, 0.5)
})
