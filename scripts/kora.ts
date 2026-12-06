// Run Kora, Momentum's fee payer on devnet: pays every trader's fees and the rent of
// the accounts Momentum's programs open for them, so nobody needs SOL.
//
//   pnpm kora            (kora-cli 2.0.5: cargo install kora-cli --version 2.0.5)
//
// The key is the "relayer" key (GAMEDAY_KEY_RELAYER, or ~/.config/gameday/relayer.json, made and
// funded by pnpm chain:setup), handed to Kora through KORA_PRIVATE_KEY. KORA_API_KEY, if set, is
// the key every request must carry (Kora reads it itself). Port KORA_PORT (default 3102); the app reaches it
// through /api/relay (KORA_URL), never from the browser.

import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { getBase58Decoder } from '@solana/kit'
import { roleKey } from '../bot/keys'
import { DEVNET_RPC, endpoints } from '../lib/chain/send'

async function main() {
  const key = await roleKey('relayer')
  const secret = getBase58Decoder().decode(key.bytes)
  // PORT is the host's (Railway sets it); KORA_PORT locally.
  const port = process.env.KORA_PORT ?? process.env.PORT ?? '3102'
  // Kora simulates and sends through one RPC; the bot's comma list doesn't apply here.
  const rpcUrl = process.env.KORA_RPC_URL ?? endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC])[0]!
  const dir = join(process.cwd(), 'kora')
  console.log(`Kora fee payer ${key.address} on ${rpcUrl}, port ${port}`)
  const child = spawn('kora', ['--config', join(dir, 'kora.toml'), '--rpc-url', rpcUrl, 'rpc', 'start', '--signers-config', join(dir, 'signers.toml'), '--port', port], {
    stdio: 'inherit',
    env: { ...process.env, KORA_PRIVATE_KEY: secret },
  })
  child.on('error', (e) => { console.error(`Couldn't start kora (${e.message}). Install it: cargo install kora-cli --version 2.0.5`); process.exit(1) })
  child.on('exit', (code) => process.exit(code ?? 0))
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig))
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
