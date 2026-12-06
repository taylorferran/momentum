// Time the goal path end to end on devnet: a fresh wallet with no SOL (Kora pays) puts
// test dollars in its account and places "if <home> score, go long 50", then the bot is
// told a goal happened (as if a scoreboard had just shown it) and this script watches
// the wallet's account until the trigger has filled. It prints how long each step took
// and the price it filled at against the house's quote before the goal.
//
// The pretend goal stays on that game's devnet score for good (a Feed's score only goes
// up), so drill on a game you don't need. Run it with `pnpm kora` and the bot running
// that game (BOT_GAMES=<id>) with BOT_DRILL=1.
//
//   pnpm goal:drill <game-id>

import { address } from '@solana/kit'
import { freshKey } from '../bot/keys'
import { PDAS, UNITS } from '../lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, keySigner, Rpc, send, sleep, type Relay } from '../lib/chain/send'
import { conditionalIx, depositIxs, faucetIxs, readGame } from '../lib/chain/game'
import { decode } from '../lib/chain/accounts'
import type { Result } from '../lib/sim/feed'

const rpc = new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC, DEVNET_RPC_2]))
const KORA = process.env.KORA_URL ?? `http://127.0.0.1:${process.env.KORA_PORT ?? 3102}`
const BOT = `http://127.0.0.1:${process.env.BOT_PORT ?? 3101}`
const CONTRACTS = 50

async function kora<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(KORA, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  const j = (await r.json()) as { result?: T; error?: { message?: string } }
  if (j.error) throw new Error(`Kora: ${j.error.message}`)
  return j.result as T
}

const secs = (ms: number) => `${(ms / 1000).toFixed(2)} s`

async function main() {
  const id = process.argv[2]
  if (!id) throw new Error('pnpm goal:drill <game-id>')
  const results: Result[] = id.startsWith('epl-') ? ['home', 'draw', 'away'] : ['home', 'away']
  const payer = address((await kora<{ signer_address: string }>('getPayerSigner')).signer_address)
  const relay: Relay = { payer, submit: async (transaction) => (await kora<{ signature: string }>('signAndSendTransaction', { transaction })).signature }
  const k = await freshKey()
  const me = keySigner(k.address, k.keys)
  const trader = await PDAS.trader(k.address, 0, 0)

  const cfg = decode.gusdcConfig(await rpc.account(await PDAS.gusdcConfig()))!
  await send(rpc, [...(await faucetIxs(k.address, payer)), ...(await depositIxs(k.address, trader, Number(cfg.faucet_amount) / UNITS.share, true, payer))], me, { relay })
  let g = await readGame(rpc, id, results, k.address)
  const side = g.sides.find((s) => s.addrs.result === 'home')
  if (!side?.market || !side.feed) throw new Error('No home market on chain: is the bot running this game?')
  if (!side.levels.asks.length) throw new Error('The house is not quoting the home market yet: wait for the bot')
  const score = `${side.feed.score_home}-${side.feed.score_away}`
  await send(rpc, [await conditionalIx(side, k.address, trader, 'HomeScores', { buy: true, contracts: CONTRACTS, slippage: 0.05, reduceOnly: false })], me, { relay, computeUnits: 400_000 })
  console.log(`wallet ${k.address}: trigger placed, "if the home side scores, long ${CONTRACTS}" (score now ${score})`)

  // The bot learns of waiting triggers on its keeper pass (every 10 s).
  console.log('waiting 12 s for the bot to see the trigger...')
  await sleep(12_000)
  g = await readGame(rpc, id, results, k.address)
  const before = g.sides.find((s) => s.addrs.result === 'home')!
  const ask = before.levels.asks[0]?.price ?? null
  const index = before.feed ? before.feed.price_ppm / 1e6 : null
  console.log(`before the goal: Feed ${index === null ? '-' : (index * 100).toFixed(1)}¢, house's best ask ${ask === null ? '-' : (ask * 100).toFixed(1)}¢`)

  const t0 = Date.now()
  const r = await fetch(`${BOT}/drill?game=${encodeURIComponent(id)}&side=home`, { method: 'POST' })
  if (!r.ok) throw new Error(`bot: ${await r.text()}`)
  console.log(`goal sent to the bot at ${new Date(t0).toISOString().slice(11, 23)}`)

  let filled: { at: number; entry: number; lots: bigint } | null = null
  while (Date.now() - t0 < 30_000) {
    await sleep(100)
    const acct = decode.trader(await rpc.account(trader).catch(() => null))
    const p = acct?.positions.find((x) => x.market === side.addrs.market && x.lots !== 0n)
    if (p) { filled = { at: Date.now(), entry: (Number(p.quote) * 100) / Math.abs(Number(p.lots)) / UNITS.ppm, lots: p.lots }; break }
  }
  if (!filled) throw new Error('No fill within 30 s: check the bot log')
  const st = (await (await fetch(BOT)).json()) as { goals?: { sentMs: number | null; onChainMs: number | null; firedMs: number | null; fired: number; triggers: number; note?: string }[] }
  const rec = st.goals?.[0]
  console.log('')
  console.log(`filled: long ${Number(filled.lots) / UNITS.lotsPerContract} at ${(filled.entry * 100).toFixed(1)}¢${ask !== null ? ` (the house's ask before the goal was ${(ask * 100).toFixed(1)}¢)` : ''}`)
  if (rec) console.log(`bot: play and trigger sent ${secs(rec.sentMs ?? 0)} after the goal was seen, on chain (processed) ${secs(rec.onChainMs ?? 0)}, ${rec.fired}/${rec.triggers} triggers filled in ${secs(rec.firedMs ?? 0)}${rec.note ? ` (${rec.note})` : ''}`)
  console.log(`seen by this script (reading the account every 100 ms): ${secs(filled.at - t0)} after the goal`)
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
