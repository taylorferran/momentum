'use client'

// Wallets over Wallet Standard, sign-only: the wallet signs, the app broadcasts.
// Any Solana wallet that can sign messages and transactions is offered, Solflare
// first; a pasted address still works read only.

import { getWallets } from '@wallet-standard/app'
import type { Wallet, WalletAccount } from '@wallet-standard/base'

const CONNECT = 'standard:connect'
const DISCONNECT = 'standard:disconnect'
const EVENTS = 'standard:events'
const SIGN_MSG = 'solana:signMessage'
const SIGN_TX = 'solana:signTransaction'

interface Features {
  [CONNECT]: { connect(i?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }> }
  [DISCONNECT]?: { disconnect(): Promise<void> }
  [EVENTS]?: { on(e: 'change', cb: (p: { accounts?: readonly WalletAccount[] }) => void): () => void }
  [SIGN_MSG]: { signMessage(i: { message: Uint8Array; account: WalletAccount }): Promise<readonly { signature: Uint8Array }[]> }
  [SIGN_TX]: { signTransaction(i: { transaction: Uint8Array; account: WalletAccount; chain: string }): Promise<readonly { signedTransaction: Uint8Array }[]> }
}

export const features = (w: Wallet) => w.features as unknown as Features

export interface Connected { wallet: Wallet; account: WalletAccount }

/** Where to get Solflare when it isn't installed. */
export const SOLFLARE_URL = 'https://solflare.com/download'

export const isSolflare = (w: Pick<Wallet, 'name'>) => /^solflare\b/i.test(w.name)

/** Every installed Solana wallet that can sign, Solflare first. */
export function listWallets(): Wallet[] {
  return getWallets().get().filter((w) =>
    w.chains.some((c) => c.startsWith('solana:')) && CONNECT in w.features && SIGN_MSG in w.features && SIGN_TX in w.features)
    .sort((a, b) => Number(isSolflare(b)) - Number(isSolflare(a)) || a.name.localeCompare(b.name))
}

export function onWalletsChange(cb: () => void): () => void {
  const api = getWallets()
  const offs = [api.on('register', cb), api.on('unregister', cb)]
  return () => offs.forEach((off) => off())
}

const solana = (accounts: readonly WalletAccount[]) => accounts.find((a) => a.chains.some((c) => c.startsWith('solana:')))

export async function connect(wallet: Wallet, silent = false): Promise<Connected | null> {
  const res = await features(wallet)[CONNECT].connect(silent ? { silent: true } : undefined)
  const account = solana(res.accounts ?? wallet.accounts) ?? solana(wallet.accounts)
  return account ? { wallet, account } : null
}

export async function disconnect(c: Connected): Promise<void> {
  await features(c.wallet)[DISCONNECT]?.disconnect()
}

export function onAccountChange(c: Connected, cb: (account: WalletAccount | null) => void): () => void {
  return features(c.wallet)[EVENTS]?.on('change', ({ accounts }) => {
    if (accounts) cb(solana(accounts) ?? null)
  }) ?? (() => undefined)
}

export async function signMessage(c: Connected, message: string): Promise<Uint8Array> {
  const [r] = await features(c.wallet)[SIGN_MSG].signMessage({ message: new TextEncoder().encode(message), account: c.account })
  if (!r) throw new Error('The wallet returned no signature')
  return r.signature
}

/** Phantom only accepts the non-standard mainnet-beta id; every other wallet takes the standard one. */
const chainFor = (w: Wallet) => (w.name === 'Phantom' ? 'solana:mainnet-beta' : 'solana:mainnet')

/** Mainnet (Polymarket through Jupiter) unless `chain` says devnet: Momentum's own programs are there. */
export async function signTransaction(c: Connected, tx: Uint8Array, chain?: 'solana:devnet'): Promise<Uint8Array> {
  const [r] = await features(c.wallet)[SIGN_TX].signTransaction({ transaction: tx, account: c.account, chain: chain ?? chainFor(c.wallet) })
  if (!r) throw new Error('The wallet returned no transaction')
  return r.signedTransaction
}
