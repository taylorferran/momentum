'use client'

// One-tap trading: a session key the browser holds, granted once by Solflare.
//
// Turning it on makes an Ed25519 key in this browser (WebCrypto, not
// extractable, kept in IndexedDB) and asks Solflare to sign one grant naming
// that key, its expiry and its spending caps. After that, each Swing or Perps
// order is signed by the session key with no wallet popup. Once the programs
// are on devnet the grant becomes one transaction (create the session and
// deposit, docs/contracts.md "One-tap trading"); the session key can place and
// cancel orders, never withdraw, and stops at its expiry or its caps.

import { getBase58Decoder } from '@solana/kit'
import type { Connected } from './wallet'
import { signMessage } from './wallet'

export interface Limits {
  /** Hours the session lasts. */
  hours: number
  /** Most one order may risk, in dollars. */
  perOrder: number
  /** Most the session may risk in total, in dollars. */
  total: number
}

export const DEFAULT_LIMITS: Limits = { hours: 4, perOrder: 250, total: 1_000 }

export interface Session {
  wallet: string
  /** Base58 public key of the session key. */
  key: string
  expires: number
  limits: Limits
  spent: number
  /** Solflare's signature over the grant, base58. */
  grant: string
  created: number
}

const DB = 'gameday-session'
const STORE = 'keys'
const META = (wallet: string) => `gameday_session_${wallet}`
const b58 = getBase58Decoder()

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB is unavailable'))
  })
}

async function idb<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db()
  return new Promise<T>((resolve, reject) => {
    const req = run(d.transaction(STORE, mode).objectStore(STORE))
    req.onsuccess = () => resolve(req.result as T)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB failed'))
  })
}

/** Whether this browser can hold a session key. */
export async function supported(): Promise<boolean> {
  try {
    if (typeof indexedDB === 'undefined' || !crypto?.subtle) return false
    await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
    return true
  } catch {
    return false
  }
}

export function grantText(wallet: string, key: string, expires: number, l: Limits): string {
  return [
    'Gameday one-tap trading',
    '',
    `Wallet: ${wallet}`,
    `Session key: ${key}`,
    `Expires: ${new Date(expires).toISOString()}`,
    `Each order risks at most $${l.perOrder.toLocaleString('en-US')}; the session at most $${l.total.toLocaleString('en-US')}.`,
    '',
    'This key can place and cancel Swing and Perps orders for this wallet.',
    'It cannot withdraw or move funds anywhere else.',
  ].join('\n')
}

export function load(wallet: string): Session | null {
  try {
    const raw = localStorage.getItem(META(wallet))
    if (!raw) return null
    const s = JSON.parse(raw) as Session
    return s.wallet === wallet && s.expires > Date.now() ? s : null
  } catch {
    return null
  }
}

function save(s: Session | null, wallet: string) {
  try { s ? localStorage.setItem(META(wallet), JSON.stringify(s)) : localStorage.removeItem(META(wallet)) } catch { /* private mode */ }
}

/** One Solflare signature: makes the key, signs the grant, keeps both. */
export async function start(c: Connected, limits: Limits): Promise<Session> {
  const wallet = c.account.address
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']) as CryptoKeyPair
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const key = b58.decode(raw)
  const expires = Date.now() + limits.hours * 3600_000
  const sig = await signMessage(c, grantText(wallet, key, expires, limits))
  await idb('readwrite', (s) => s.put(pair, wallet))
  const session: Session = { wallet, key, expires, limits, spent: 0, grant: b58.decode(sig), created: Date.now() }
  save(session, wallet)
  return session
}

export async function end(wallet: string): Promise<void> {
  save(null, wallet)
  try { await idb('readwrite', (s) => s.delete(wallet)) } catch { /* nothing kept */ }
}

/** Why a session can't sign this order, or null when it can. */
export function refuse(s: Session | null, risk: number): string | null {
  if (!s) return 'One-tap is off'
  if (s.expires <= Date.now()) return 'The session has ended'
  if (risk > s.limits.perOrder + 1e-9) return `Over the $${s.limits.perOrder} per-order cap`
  if (s.spent + risk > s.limits.total + 1e-9) return `Over the session’s $${s.limits.total} cap`
  return null
}

/** Sign an order with the session key. Returns the signature (base58) and the session with its spend counted. */
export async function sign(s: Session, order: string, risk: number): Promise<{ signature: string; session: Session }> {
  const pair = await idb<CryptoKeyPair | undefined>('readonly', (st) => st.get(s.wallet))
  if (!pair) throw new Error('The session key is gone from this browser')
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(order)))
  const session = { ...s, spent: s.spent + risk }
  save(session, s.wallet)
  return { signature: b58.decode(sig), session }
}
