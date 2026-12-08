// Devnet JSON-RPC, and building, simulating, signing, sending and confirming a
// transaction. One signer pays and signs (a wallet, the one-tap session key or a
// bot key); fresh account keypairs (order books) sign after it. Client-safe.

import {
  appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction,
  getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, pipe, setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, getBase58Decoder,
  type Address, type Blockhash, type Instruction, type Transaction,
} from '@solana/kit'
import { CODERS, PROGRAMS, RELAYER, type ProgramName } from './programs'

export const DEVNET_RPC = 'https://api.devnet.solana.com'
/** A second free devnet endpoint (OnFinality's public one), with its own per-IP allowance and browser CORS. */
export const DEVNET_RPC_2 = 'https://solana-devnet.api.onfinality.io/public'

/** Endpoints from an env value: one URL or several, comma-separated; else `fallback`. */
export const endpoints = (env: string | undefined, fallback: string[]) => {
  const list = (env ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  return list.length ? list : fallback
}

interface Endpoint { url: string; gapMs: number; next: number; cool: number; strikes: number }

/**
 * JSON-RPC over one or more devnet endpoints. Free endpoints allow about 10
 * requests a second per IP and answer 429 past that, so each endpoint is paced
 * (`perSecond`), and a 429 rests that endpoint for a few seconds and moves the
 * request to another one instead of retrying into the limit.
 */
export class Rpc {
  private id = 0
  private eps: Endpoint[]
  constructor(urls: string | string[] = [DEVNET_RPC, DEVNET_RPC_2], perSecond = 6) {
    const list = typeof urls === 'string' ? [urls] : urls.length ? urls : [DEVNET_RPC]
    this.eps = list.map((url) => ({ url, gapMs: 1000 / perSecond, next: 0, cool: 0, strikes: 0 }))
  }

  get url() { return this.eps[0]!.url }

  /** The endpoint free soonest, and when this request may go on it. */
  private pick(): { ep: Endpoint; at: number } {
    const now = Date.now()
    let best: { ep: Endpoint; at: number } | null = null
    for (const ep of this.eps) {
      const at = Math.max(now, ep.next, ep.cool)
      if (!best || at < best.at) best = { ep, at }
    }
    best!.ep.next = best!.at + best!.ep.gapMs
    return best!
  }

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const { ep, at } = this.pick()
      if (at > Date.now()) await sleep(at - Date.now())
      let res: Response
      try {
        res = await fetch(ep.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }) })
      } catch (e) {
        if (attempt < 3) { ep.cool = Date.now() + 2_000; continue }
        throw new Error(`Devnet RPC ${method}: ${(e as Error).message}`)
      }
      if (res.status === 429 || res.status >= 500) {
        ep.strikes++
        ep.cool = Date.now() + Math.min(30_000, 2_000 * 2 ** Math.min(ep.strikes - 1, 4))
        if (attempt < 6) continue
        throw new Error(res.status === 429 ? 'Devnet is rate-limiting this connection. Wait a few seconds and try again.' : `Devnet RPC ${method}: HTTP ${res.status}`)
      }
      ep.strikes = 0
      if (!res.ok) throw new Error(`Devnet RPC ${method}: HTTP ${res.status}`)
      const j = (await res.json()) as { result?: T; error?: { message: string; code: number } }
      if (j.error) throw new Error(`Devnet RPC ${method}: ${j.error.message}`)
      return j.result as T
    }
  }

  /** Raw account bytes (null where none), in batches of 100. */
  async accounts(addrs: Address[]): Promise<(Uint8Array | null)[]> {
    const out: (Uint8Array | null)[] = []
    for (let i = 0; i < addrs.length; i += 100) {
      const r = await this.call<{ value: ({ data: [string, string] } | null)[] }>('getMultipleAccounts', [addrs.slice(i, i + 100), { encoding: 'base64', commitment: 'confirmed' }])
      for (const v of r.value) out.push(v ? b64(v.data[0]) : null)
    }
    return out
  }

  async account(a: Address): Promise<Uint8Array | null> { return (await this.accounts([a]))[0] ?? null }

  async lamports(a: Address): Promise<bigint> { return BigInt((await this.call<{ value: number }>('getBalance', [a, { commitment: 'confirmed' }])).value) }

  async rent(space: number): Promise<bigint> { return BigInt(await this.call<number>('getMinimumBalanceForRentExemption', [space])) }

  async slot(): Promise<number> { return this.call<number>('getSlot', [{ commitment: 'confirmed' }]) }

  /**
   * Send a signed transaction to every endpoint at once, outside the pacing: for the
   * goal path, where a second matters more than a rate limit. Resolves when the first
   * endpoint takes it.
   */
  async broadcast(wire: string): Promise<void> {
    await Promise.any(this.eps.map(async (ep) => {
      const res = await fetch(ep.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method: 'sendTransaction', params: [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 5 }] }) })
      const j = (await res.json()) as { error?: { message: string } }
      if (!res.ok || j.error) throw new Error(j.error?.message ?? `HTTP ${res.status}`)
    })).catch((e: AggregateError) => { throw new Error(`Devnet RPC sendTransaction: ${(e.errors?.[0] as Error)?.message ?? e.message}`) })
  }

  /** A signature's state as soon as the cluster has it ('processed' counts), or null while unseen. */
  async seen(signature: string): Promise<{ err: unknown; status: string | null } | null> {
    const r = await this.call<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[signature]])
    const v = r.value[0]
    return v ? { err: v.err, status: v.confirmationStatus ?? null } : null
  }

  private bh: { at: number; value: { blockhash: string; lastValidBlockHeight: number } } | null = null
  /** A recent blockhash, reused for 20 s (one is good for about a minute). */
  async blockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    if (this.bh && Date.now() - this.bh.at < 20_000) return this.bh.value
    const r = await this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }])
    this.bh = { at: Date.now(), value: r.value }
    return r.value
  }
}

export const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
export const toB64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s) }
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** SPL token account amount (bytes 64..72), or 0 when the account isn't there. */
export const tokenAmount = (data: Uint8Array | null): bigint => (data && data.length >= 72 ? new DataView(data.buffer, data.byteOffset + 64, 8).getBigUint64(0, true) : 0n)

export interface Signer {
  address: Address
  /** Takes wire bytes, gives them back signed. */
  sign(tx: Uint8Array): Promise<Uint8Array>
}

/** A signer from a key pair held in this process (the bot, the setup script, the one-tap session key). */
export function keySigner(addr: Address, keys: CryptoKeyPair): Signer {
  return { address: addr, sign: (tx) => signWith(tx, [keys]) }
}

export async function signWith(tx: Uint8Array, keys: CryptoKeyPair[]): Promise<Uint8Array> {
  const t = getTransactionDecoder().decode(tx) as Transaction
  const signed = await partiallySignTransaction(keys, t)
  return new Uint8Array(getTransactionEncoder().encode(signed))
}

export class Unconfirmed extends Error {
  constructor(readonly signature: string) { super('Sent, but not confirmed yet. Check again before trying once more.') }
}

/** The program's own words for a failed simulation, when it gives them. */
export function explain(err: unknown, logs: string[] | null | undefined): string {
  const named = logs?.map((l) => /Error Message: (.+?)\.?$/.exec(l)?.[1]).find(Boolean)
  if (named) return named
  const custom = (err as { InstructionError?: [number, { Custom?: number }] })?.InstructionError
  const code = custom?.[1]?.Custom
  if (code !== undefined) {
    const program = logs?.map((l) => /Program (\w+) failed/.exec(l)?.[1]).find(Boolean)
    const name = (Object.keys(PROGRAMS) as ProgramName[]).find((k) => PROGRAMS[k] === program)
    const msg = name ? CODERS[name].error(code) : null
    if (msg) return msg
    if (code === 1) return 'Not enough funds'
    return `Program error ${code}`
  }
  if (logs?.some((l) => /out of memory/i.test(l))) return 'This order matches too many price levels for one transaction. Try a smaller size'
  if (logs?.some((l) => /exceeded CUs meter|computational budget exceeded/i.test(l)) || JSON.stringify(err).includes('ComputationalBudgetExceeded')) return 'This order is too big for one transaction. Try a smaller size'
  if (logs?.some((l) => /insufficient lamports|Attempt to debit an account but found no record of a prior credit/i.test(l)) || JSON.stringify(err).includes('AccountNotFound')) return 'This wallet needs devnet SOL for network fees'
  return `Simulation failed: ${JSON.stringify(err)}`
}

const signedListeners = new Set<() => void>()
/** Told each time a transaction is signed and about to go out (the app's "Sending transaction" toast). */
export function onSigned(f: () => void): () => void {
  signedListeners.add(f)
  return () => { signedListeners.delete(f) }
}

export interface SendOpts {
  /** Extra keypairs that sign after the payer (fresh accounts). */
  extra?: CryptoKeyPair[]
  computeUnits?: number
  /** Skip the simulation (the bot, for speed, on transactions it builds often). */
  skipSimulation?: boolean
  /** Return without waiting for confirmation. */
  noWait?: boolean
  /** Send to every endpoint at once (Rpc.broadcast). */
  broadcast?: boolean
  /**
   * Someone else pays the fee (a Kora node): the message's fee payer is `relay.payer`, `payer`
   * and `also` only sign as authorities, and the relay adds its signature and sends it.
   */
  relay?: Relay
  /** More signers after `payer` (the wallet and the session key in one transaction). */
  also?: Signer[]
}

/** A fee payer that signs and sends for us (Kora's signAndSendTransaction). */
export interface Relay {
  payer: Address
  /** Takes the base64 wire transaction signed by everyone else; gives back its signature. */
  submit(tx: string): Promise<string>
}

export async function send(rpc: Rpc, ixs: Instruction[], payer: Signer, o: SendOpts = {}): Promise<string> {
  // An order that takes liquidity needs the relay's signature, so it can't go any other way.
  if (!o.relay && ixs.some((i) => i.accounts?.some((a) => a.address === RELAYER))) throw new RelayNeeded()
  const bh = { value: await rpc.blockhash() }
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(o.relay?.payer ?? payer.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.value.blockhash as Blockhash, lastValidBlockHeight: BigInt(bh.value.lastValidBlockHeight) }, m),
    (m) => setTransactionMessageComputeUnitLimit(o.computeUnits ?? 400_000, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  )
  const unsigned = new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)))
  if (!o.skipSimulation) {
    const sim = await rpc.call<{ value: { err: unknown; logs?: string[] | null } }>('simulateTransaction', [
      toB64(unsigned), { encoding: 'base64', sigVerify: false, commitment: 'confirmed', replaceRecentBlockhash: true },
    ])
    if (sim.value.err) throw new Error(explain(sim.value.err, sim.value.logs))
  }
  let signed = await payer.sign(unsigned)
  for (const s of o.also ?? []) signed = await s.sign(signed)
  if (o.extra?.length) signed = await signWith(signed, o.extra)
  for (const f of signedListeners) f()
  const tx = getTransactionDecoder().decode(signed) as Transaction
  let signature: string
  if (o.relay) {
    signature = await o.relay.submit(getBase64EncodedWireTransaction(tx))
  } else {
    signature = getBase58Decoder().decode(Object.values(tx.signatures)[0] as Uint8Array)
    if (o.broadcast) await rpc.broadcast(getBase64EncodedWireTransaction(tx))
    else await rpc.call<string>('sendTransaction', [getBase64EncodedWireTransaction(tx), { encoding: 'base64', skipPreflight: true, maxRetries: 3 }])
  }
  if (!o.noWait) await confirm(rpc, signature)
  return signature
}

/** A taker order without the relay: Kora is down or unreachable. */
export class RelayNeeded extends Error {
  constructor() { super('The trading relay is offline, so orders can’t be placed right now. Try again in a minute.') }
}

export async function confirm(rpc: Rpc, signature: string, ms = 40_000): Promise<void> {
  const deadline = Date.now() + ms
  let wait = 600
  while (Date.now() < deadline) {
    await sleep(wait)
    wait = Math.min(wait + 400, 2_000)
    const r = await rpc.call<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[signature]])
    const s = r.value[0]
    if (s?.err) {
      const tx = await rpc.call<{ meta?: { logMessages?: string[] } } | null>('getTransaction', [signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]).catch(() => null)
      throw new Error(explain(s.err, tx?.meta?.logMessages))
    }
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return
  }
  throw new Unconfirmed(signature)
}
