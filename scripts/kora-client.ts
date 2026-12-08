// Kora as the scripts reach it: straight to its JSON-RPC (the site goes through
// /api/relay, which adds the taker delay and limits). Its signature as fee payer is
// also the relay signature every taker order needs.

import { address } from '@solana/kit'
import type { Relay } from '../lib/chain/send'

const KORA = process.env.KORA_URL ?? `http://127.0.0.1:${process.env.KORA_PORT ?? 3102}`

async function kora<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(KORA, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(process.env.KORA_API_KEY ? { 'x-api-key': process.env.KORA_API_KEY } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const j = (await r.json()) as { result?: T; error?: { message?: string } }
  if (j.error) throw new Error(`Kora: ${j.error.message}`)
  return j.result as T
}

/** Kora's fee payer, and a submit that has Kora sign and send. Throws if Kora isn't running. */
export async function koraRelay(): Promise<Relay> {
  const payer = address((await kora<{ signer_address: string }>('getPayerSigner')).signer_address)
  return { payer, submit: async (transaction) => (await kora<{ signature: string }>('signAndSendTransaction', { transaction })).signature }
}
