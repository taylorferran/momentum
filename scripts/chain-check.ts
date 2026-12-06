// Simulate, without signing, the transactions a wallet sends from the site, with
// Kora's fee payer (the relayer key) paying as it does live: the one-tap grant, a
// deposit, a Perps market buy and a Swing buy from the trading account, signed by
// the wallet and by a session key. Shows what the programs say before anyone opens
// Solflare. Reads only.
//
//   pnpm chain:check <wallet> <game-id>

import {
  address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getTransactionEncoder, pipe,
  setTransactionMessageComputeUnitLimit, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  type Address, type Blockhash, type Instruction,
} from '@solana/kit'
import { roleKey } from '../bot/keys'
import { createTraderIx, delegateIx, depositIxs, perpOrderIx, readGame, swingOrderAcctIx } from '../lib/chain/game'
import { PDAS } from '../lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, explain, Rpc, toB64 } from '../lib/chain/send'
import type { Result } from '../lib/sim/feed'

const rpc = new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC_2, DEVNET_RPC]))

async function simulate(what: string, payer: Address, ixs: Instruction[]) {
  const bh = await rpc.blockhash()
  const m = pipe(createTransactionMessage({ version: 0 }), (x) => setTransactionMessageFeePayer(payer, x),
    (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as Blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, x),
    (x) => setTransactionMessageComputeUnitLimit(400_000, x), (x) => appendTransactionMessageInstructions(ixs, x))
  const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(m)))
  const r = await rpc.call<{ value: { err: unknown; logs?: string[]; unitsConsumed?: number } }>('simulateTransaction', [toB64(bytes), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }])
  console.log(`${what}: ${r.value.err ? `REFUSED: ${explain(r.value.err, r.value.logs)}` : `ok (${r.value.unitsConsumed} CU)`}`)
  if (r.value.err) console.log(r.value.logs?.slice(-6).join('\n'))
}

async function main() {
  const [w, id] = process.argv.slice(2)
  if (!w || !id) throw new Error('pnpm chain:check <wallet> <game-id>')
  const me = address(w)
  const relayer = (await roleKey('relayer')).address
  // The share last: Perps trades the results, Swing the share.
  const results: Result[] = [...(id.startsWith('epl-') ? ['home', 'draw', 'away'] as const : ['home', 'away'] as const), 'share']
  const g = await readGame(rpc, id, results, me)
  const cross = await PDAS.trader(me, 0, 0)
  const h = g.holder!
  console.log(`fee payer ${relayer}, ${Number(await rpc.lamports(relayer)) / 1e9} SOL`)
  console.log(`wallet: ${h.usdc} gUSDC, ${h.sol} SOL; account ${h.cross.acct ? `exists, collateral ${Number(h.cross.acct.collateral) / 1e6}, trading key ${h.cross.acct.position_authority}` : 'not made yet'}`)
  for (const s of g.sides) console.log(`${s.addrs.result}: feed ${s.feed ? ['live', 'halted', 'final'][s.feed.status] : 'missing'}, best bid ${s.levels.bids[0]?.price ?? '-'} ask ${s.levels.asks[0]?.price ?? '-'}`)

  const key = h.cross.acct && h.cross.acct.position_authority !== me ? h.cross.acct.position_authority : address('11111111111111111111111111111112')
  const grant: Instruction[] = []
  if (!h.cross.acct) grant.push(await createTraderIx(me, relayer, cross))
  grant.push(await delegateIx(me, cross, key))
  await simulate('one-tap grant', relayer, grant)

  const side = g.sides.find((s) => s.market && s.levels.asks.length)
  if (!side) return console.log('No market has asks: is the bot running?')
  const price = Math.min(0.999, side.levels.asks[0]!.price + 0.01)
  await simulate(`deposit $100 and buy 10 ${side.addrs.result} (wallet signs)`, relayer, [
    ...(await depositIxs(me, cross, 100, !h.cross.acct, relayer)),
    await perpOrderIx(side, me, cross, { side: 'buy', contracts: 10, price, kind: 'ImmediateOrCancel' }),
  ])
  if (h.cross.acct) await simulate(`buy 10 ${side.addrs.result} (session key signs)`, relayer, [await perpOrderIx(side, key, cross, { side: 'buy', contracts: 10, price, kind: 'ImmediateOrCancel' })])

  const now = Math.floor(Date.now() / 1000)
  const win = g.windows.find((w) => w.market && w.market.status === 0 && w.addrs.start <= now && w.book?.asks.length)
  if (!win) return console.log('No open Swing window with asks.')
  if (!h.cross.acct) return console.log('Swing pays from the account: deposit first to check it.')
  const cents = win.book!.asks[0]!.price
  const at = `${win.result} ${new Date(win.addrs.start * 1000).toISOString().slice(11, 16)}`
  for (const [who, signer] of [['wallet', me], ['session key', key]] as const) {
    await simulate(`Swing: buy 1 Up at ${cents}¢ in ${at} (${who} signs)`, relayer, [await swingOrderAcctIx(win, signer, relayer, me, { action: 'buy', outcome: 'up', cents, shares: 1 })])
  }
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
