// SERVER-ONLY. What /api/relay checks in a transaction before Kora signs it as fee payer.
//
// Kora's policy (kora/kora.toml) lets the fee payer fund account creation, because
// trading opens accounts (a trading account, a Swing balance, a token account), and Kora
// 2.0.5 can't limit that to our programs' CPIs. So the relay closes the rest itself:
// - a top-level System or Token instruction may not name the fee payer, so nobody can
//   have it create (and fund) an account of their own, or move its lamports;
// - an associated token account may only be made for gUSDC;
// - the rent a transaction would make the fee payer spend is measured by simulating it
//   (preBalances minus postBalances minus the fee), and held to a budget per IP and a
//   budget for everyone, a day each.

import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit'
import { ATA_PROGRAM, CODERS, GUSDC_MINT, PROGRAMS, SYSTEM } from '@/lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, Rpc } from '@/lib/chain/send'

const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'])

const TAKERS = [
  { program: PROGRAMS.perps as string, disc: CODERS.perps.instruction('place_order').discriminator },
  { program: PROGRAMS.swing as string, disc: CODERS.swing.instruction('place_order').discriminator },
  { program: PROGRAMS.swing as string, disc: CODERS.swing.instruction('place_order_acct').discriminator },
]

export interface Seen {
  /** The fee payer the transaction names (Kora checks it is its own). */
  payer: string
  /** The key that signed it besides the fee payer. */
  signer: string
  /** It takes liquidity: an order instruction that passes the relay key (the fee payer). */
  taker: boolean
  /** Some instruction passes the fee payer, so it may fund rent: measure it. */
  funds: boolean
  /** Why the relay won't pass it on, if it won't. */
  refused: string | null
}

/** Reads a base64 wire transaction. Null if it doesn't parse. */
export function inspect(b64: string): Seen | null {
  try {
    const tx = getTransactionDecoder().decode(Buffer.from(b64, 'base64'))
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
    const keys = msg.staticAccounts as string[]
    const payer = keys[0] ?? ''
    const signer = keys[1] ?? keys[0] ?? ''
    // Legacy and v0 messages list compiled instructions; the app sends v0.
    const ixs = ('instructions' in msg ? msg.instructions : []) as readonly { programAddressIndex: number; accountIndices?: readonly number[]; data?: Uint8Array }[]
    let taker = false
    let funds = false
    let refused: string | null = null
    for (const i of ixs) {
      const program = keys[i.programAddressIndex] ?? ''
      const accounts = i.accountIndices ?? []
      const data = i.data ?? new Uint8Array()
      const passesPayer = accounts.includes(0)
      if ((program === SYSTEM || TOKEN_PROGRAMS.has(program)) && passesPayer) refused ??= 'The fee payer only pays for trading, not for transfers or new accounts of your own'
      if (program === ATA_PROGRAM && accounts[0] === 0 && keys[accounts[3] ?? -1] !== GUSDC_MINT) refused ??= 'The fee payer only opens gUSDC token accounts'
      const isTaker = TAKERS.some((t) => t.program === program && t.disc.every((b, k) => data[k] === b))
      if (isTaker && passesPayer) taker = true
      if (passesPayer) funds = true
    }
    return { payer, signer, taker, funds, refused }
  } catch {
    return null
  }
}

let rpc: Rpc | null = null

/**
 * Lamports the fee payer would spend beyond the fee if this transaction landed now: the
 * rent of the accounts it opens. Null when the simulation fails (Kora will refuse it with
 * the program's own error, and a failed transaction funds nothing).
 */
export async function rentFunded(b64: string): Promise<number | null> {
  rpc ??= new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC, DEVNET_RPC_2]))
  const r = await rpc.call<{ value: { err: unknown; fee?: number; preBalances?: number[]; postBalances?: number[] } }>('simulateTransaction', [
    b64, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
  ])
  const v = r.value
  if (v.err) return null
  const pre = v.preBalances?.[0]
  const post = v.postBalances?.[0]
  if (pre === undefined || post === undefined) throw new Error('The simulation gave no balances')
  return Math.max(0, pre - post - (v.fee ?? 0))
}
