// Trade once on devnet as a fresh test wallet, with the same instruction
// builders the browser uses, against the house the bot is running:
// gUSDC from the admin, a deposit, a Perps market buy and its close, a TP
// trigger placed and cancelled, and a Swing Up buy and sale from the trading
// account. Run it while `pnpm bot` and `pnpm kora` run: the wallet pays its own
// fees, but a taker order needs the relay's signature, so those go through Kora.
//
//   pnpm chain:smoke <game-id>

import { address } from '@solana/kit'
import { adminKey, freshKey } from '../bot/keys'
import { koraRelay } from './kora-client'
import { ata, createAtaIx, GUSDC_MINT, ix, PDAS, transferSolIx, USD } from '../lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, keySigner, Rpc, send, tokenAmount } from '../lib/chain/send'
import {
  cancelConditionalIx, conditionalIx, depositIxs, perpOrderIx, readGame, swingOrderAcctIx, windowStart, type ChainGame,
} from '../lib/chain/game'
import type { Result } from '../lib/sim/feed'

const rpc = new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC, DEVNET_RPC_2]))

async function main() {
  const id = process.argv[2]
  if (!id) throw new Error('pnpm chain:smoke <game-id>')
  // The share last: Perps trades the results, Swing the share.
  const results: Result[] = [...(id.startsWith('epl-') ? ['home', 'draw', 'away'] as const : ['home', 'away'] as const), 'share']
  const admin = await adminKey()
  const relay = await koraRelay()
  const k = await freshKey()
  const me = keySigner(k.address, k.keys)
  console.log(`test wallet ${k.address}`)
  await send(rpc, [transferSolIx(admin.address, k.address, 200_000_000n), await createAtaIx(admin.address, k.address),
    await ix('gusdc', 'mint_to', { admin: admin.address, mint: GUSDC_MINT, to: await ata(k.address) }, { amount: BigInt(1_000 * USD) })], admin)
  const trader = await PDAS.trader(k.address, 0, 0)
  await send(rpc, await depositIxs(k.address, trader, 500, true), me)
  console.log('deposited $500')

  let g: ChainGame = await readGame(rpc, id, results, k.address)
  const side = g.sides.find((s) => s.market && s.levels.asks.length)
  if (!side) throw new Error('No market with asks: is the bot running and the Feed live?')
  const ask = side.levels.asks[0]!
  console.log(`${side.addrs.result}: best bid ${side.levels.bids[0]?.price} ask ${ask.price} (${ask.size} contracts), makers ${side.makers.length}`)
  await send(rpc, [await perpOrderIx(side, k.address, trader, { side: 'buy', contracts: 100, price: Math.min(0.999, ask.price + 0.02), kind: 'ImmediateOrCancel' })], me, { relay })
  g = await readGame(rpc, id, results, k.address)
  const pos = g.holder?.cross.acct?.positions.find((p) => p.market === side.addrs.market)
  console.log(`position ${Number(pos?.lots ?? 0n) / 100} contracts, entry ${pos && pos.lots ? (Number(pos.quote) * 100 / Number(pos.lots) / 1e6).toFixed(4) : '-'}, collateral ${Number(g.holder?.cross.acct?.collateral ?? 0n) / USD}`)

  const s2 = g.sides.find((s) => s.addrs.result === side.addrs.result)!
  await send(rpc, [await conditionalIx(s2, k.address, trader, { TakeProfit: { price_ppm: 990_000 } }, { buy: false, contracts: 0, slippage: 0, reduceOnly: true })], me)
  g = await readGame(rpc, id, results, k.address)
  const cond = g.holder?.cross.acct?.conditionals.find((c) => c.active)
  console.log(`TP placed: id ${cond?.id}, trigger ${cond?.trigger} at ${cond?.trigger_price_ppm}`)
  if (cond) await send(rpc, [await cancelConditionalIx(s2, k.address, trader, cond.id)], me)

  let s3 = g.sides.find((s) => s.addrs.result === side.addrs.result)!
  for (let i = 0; i < 10 && !s3.levels.bids.length; i++) {
    await new Promise((r) => setTimeout(r, 3_000))
    g = await readGame(rpc, id, results, k.address)
    s3 = g.sides.find((s) => s.addrs.result === side.addrs.result)!
  }
  const bid = s3.levels.bids[0]
  if (!bid) throw new Error('No bids to close against: the house spline lapsed (is the bot running?)')
  await send(rpc, [await perpOrderIx(s3, k.address, trader, { side: 'sell', contracts: 100, price: Math.max(0.001, bid.price - 0.02), kind: 'ImmediateOrCancel', reduceOnly: true })], me, { relay })
  g = await readGame(rpc, id, results, k.address)
  console.log(`closed: position ${Number(g.holder?.cross.acct?.positions.find((p) => p.market === side.addrs.market)?.lots ?? 0n) / 100}, collateral ${Number(g.holder?.cross.acct?.collateral ?? 0n) / USD}`)

  const cur = windowStart(Math.floor(Date.now() / 1000))
  const w = g.windows.find((x) => x.addrs.start === cur && x.market && x.book?.asks.length)
  if (!w) { console.log('No Swing window with house quotes right now: skipped the Swing buy'); return }
  const upAsk = w.book!.asks[0]!.price
  await send(rpc, [await swingOrderAcctIx(w, k.address, relay.payer, k.address, { action: 'buy', outcome: 'up', cents: upAsk, shares: 10 })], me, { relay })
  g = await readGame(rpc, id, results, k.address)
  const w2 = g.windows.find((x) => x.addrs.market === w.addrs.market)!
  console.log(`Swing ${w.result} ${new Date(cur * 1000).toISOString().slice(11, 16)}: bought ${w2.held.up} Up at ${upAsk}¢; account ${Number(g.holder?.cross.acct?.collateral ?? 0n) / USD}`)
  const sBid = w2.book?.bids[0]?.price
  if (sBid && w2.held.up >= 1) {
    await send(rpc, [await swingOrderAcctIx(w2, k.address, relay.payer, k.address, { action: 'sell', outcome: 'up', cents: sBid, shares: Math.floor(w2.held.up) })], me, { relay })
    g = await readGame(rpc, id, results, k.address)
    console.log(`sold at ${sBid}¢: ${g.windows.find((x) => x.addrs.market === w.addrs.market)!.held.up} Up left; account ${Number(g.holder?.cross.acct?.collateral ?? 0n) / USD}`)
  }
  void address; void tokenAmount
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
