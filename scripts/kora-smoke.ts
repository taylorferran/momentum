// Trade through Kora as a fresh wallet with no SOL at all, the way the site does:
// the faucet straight into a new trading account, a Perps buy, and a Swing buy and
// sale from the account. Kora (pnpm kora) pays every fee and rent. Run it while
// `pnpm kora` and `pnpm bot` run.
//
//   pnpm kora:smoke <game-id>          (HOLD=1 keeps the Swing shares, to watch the bot pay them out)

import { address } from '@solana/kit'
import { freshKey } from '../bot/keys'
import { PDAS, UNITS } from '../lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, keySigner, Rpc, send, type Relay } from '../lib/chain/send'
import { depositIxs, faucetIxs, perpOrderIx, readGame, swingOrderAcctIx, windowStart } from '../lib/chain/game'
import { decode } from '../lib/chain/accounts'
import type { Result } from '../lib/sim/feed'

const rpc = new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC, DEVNET_RPC_2]))
const KORA = process.env.KORA_URL ?? `http://127.0.0.1:${process.env.KORA_PORT ?? 3102}`

async function kora<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(KORA, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  const j = (await r.json()) as { result?: T; error?: { message?: string } }
  if (j.error) throw new Error(`Kora: ${j.error.message}`)
  return j.result as T
}

async function main() {
  const id = process.argv[2]
  if (!id) throw new Error('pnpm kora:smoke <game-id>')
  // The share last: Perps trades the results, Swing the share.
  const results: Result[] = [...(id.startsWith('epl-') ? ['home', 'draw', 'away'] as const : ['home', 'away'] as const), 'share']
  const payer = address((await kora<{ signer_address: string }>('getPayerSigner')).signer_address)
  const relay: Relay = { payer, submit: async (transaction) => (await kora<{ signature: string }>('signAndSendTransaction', { transaction })).signature }
  const k = await freshKey()
  const me = keySigner(k.address, k.keys)
  const trader = await PDAS.trader(k.address, 0, 0)
  console.log(`test wallet ${k.address} (${await rpc.lamports(k.address)} lamports), fee payer ${payer}`)

  const cfg = decode.gusdcConfig(await rpc.account(await PDAS.gusdcConfig()))!
  const dollars = Number(cfg.faucet_amount) / UNITS.share
  await send(rpc, [...(await faucetIxs(k.address, payer)), ...(await depositIxs(k.address, trader, dollars, true, payer))], me, { relay })
  let g = await readGame(rpc, id, results, k.address)
  console.log(`faucet into a new account: collateral ${Number(g.holder?.cross.acct?.collateral ?? 0n) / UNITS.share}`)

  const side = g.sides.find((s) => s.market && s.levels.asks.length)
  if (!side) throw new Error('No market with asks: is the bot running?')
  await send(rpc, [await perpOrderIx(side, k.address, trader, { side: 'buy', contracts: 20, price: Math.min(0.999, side.levels.asks[0]!.price + 0.02), kind: 'ImmediateOrCancel' })], me, { relay, computeUnits: 600_000 })
  g = await readGame(rpc, id, results, k.address)
  console.log(`Perps: ${Number(g.holder?.cross.acct?.positions.find((p) => p.market === side.addrs.market)?.lots ?? 0n) / 100} ${side.addrs.result} contracts`)

  const cur = windowStart(Math.floor(Date.now() / 1000))
  const w = g.windows.find((x) => x.addrs.start === cur && x.market && x.book?.asks.length)
  if (!w) return console.log('No Swing window with quotes right now: skipped Swing')
  await send(rpc, [await swingOrderAcctIx(w, k.address, payer, k.address, { action: 'buy', outcome: 'up', cents: w.book!.asks[0]!.price, shares: 5 })], me, { relay })
  g = await readGame(rpc, id, results, k.address)
  const w2 = g.windows.find((x) => x.addrs.market === w.addrs.market)!
  console.log(`Swing: holds ${w2.held.up} Up; account ${Number(g.holder?.cross.acct?.collateral ?? 0n) / UNITS.share}`)
  const bid = w2.book?.bids[0]?.price
  if (bid && w2.held.up >= 1 && !process.env.HOLD) {
    await send(rpc, [await swingOrderAcctIx(w2, k.address, payer, k.address, { action: 'sell', outcome: 'up', cents: bid, shares: Math.floor(w2.held.up) })], me, { relay })
    g = await readGame(rpc, id, results, k.address)
    console.log(`Swing sold: ${g.windows.find((x) => x.addrs.market === w.addrs.market)!.held.up} Up left; account ${Number(g.holder?.cross.acct?.collateral ?? 0n) / UNITS.share}`)
  }
  console.log(`test wallet still has ${await rpc.lamports(k.address)} lamports`)
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
