'use client'

// The browser's link to Momentum's devnet programs: the RPC, the fee relay (Kora,
// through /api/relay), the two ways an order is signed (Solflare, or the one-tap
// session key), and the account's balance for the top bar.

import { useEffect, useSyncExternalStore } from 'react'
import { address, type Address } from '@solana/kit'
import { decode } from '../chain/accounts'
import { ata, PDAS, UNITS } from '../chain/programs'
import { ISOLATED } from '../chain/game'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, keySigner, Rpc, tokenAmount, type Relay, type Signer } from '../chain/send'
import { keyPair, type Session } from './session'
import { signTransaction, type Connected } from './wallet'

// The browser starts on the second endpoint, leaving the first to the bot when both run on one machine.
export const rpc = new Rpc(endpoints(process.env.NEXT_PUBLIC_DEVNET_RPC_URL, [DEVNET_RPC_2, DEVNET_RPC]), 5)

export const walletSigner = (c: Connected): Signer => ({
  address: address(c.account.address),
  sign: (tx) => signTransaction(c, tx, 'solana:devnet'),
})

export async function sessionSigner(s: Session): Promise<Signer> {
  return keySigner(address(s.key), await keyPair(s))
}

export const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`

// --- The fee relay --------------------------------------------------------------------

let payer: { at: number; p: Promise<Address | null> } | null = null

/**
 * Kora, which pays every fee and rent so traders need no SOL. Null when it's offline (the
 * signer then pays its own fee); asked again after a minute either way.
 */
export async function relay(): Promise<Relay | null> {
  if (!payer || Date.now() - payer.at > 60_000) {
    payer = {
      at: Date.now(),
      p: fetch('/api/relay', { cache: 'no-store' })
        .then(async (r) => (r.ok ? address(((await r.json()) as { payer: string }).payer) : null))
        .catch(() => null),
    }
  }
  const p = await payer.p
  if (!p) return null
  return {
    payer: p,
    submit: async (transaction) => {
      const r = await fetch('/api/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transaction }) })
      const j = (await r.json().catch(() => null)) as { signature?: string; error?: string } | null
      if (!r.ok || !j?.signature) {
        if (r.status === 503) payer = null
        throw new Error(j?.error ?? `The fee relay answered ${r.status}`)
      }
      return j.signature
    },
  }
}

// --- The balance ----------------------------------------------------------------------

export interface Balances {
  wallet: string
  /** gUSDC in the wallet. */
  cash: number
  /** Collateral in the trading accounts (cross and isolated). */
  collateral: number
  /** Collateral in the cross account alone: what Deposit and Withdraw move. */
  trading: number
  /** Whether the cross account exists yet (made by the first deposit). */
  account: boolean
  /** Open P&L at each market's Feed price. */
  open: number
  /** Collateral plus open P&L: the one figure the top bar shows as Balance. */
  portfolio: number
  positions: number
  /** Each open Perps position, for /positions: the game and result its Feed names, size (positive long), entry and mark. */
  held: MomentumPosition[]
  sol: number
  at: number
}

export interface MomentumPosition { gameId: string; outcome: number; contracts: number; entry: number; mark: number | null; pnl: number | null; locked: boolean }

let current: Balances | null = null
const subs = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | null = null
let watching: string | null = null
let users = 0

async function load(wallet: string): Promise<void> {
  const w = address(wallet)
  const traders = [await PDAS.trader(w, 0, 0), ...(await Promise.all(Array.from({ length: ISOLATED }, (_, i) => PDAS.trader(w, 0, i + 1))))]
  const [bytes, lamports] = await Promise.all([rpc.accounts([await ata(w), ...traders]), rpc.lamports(w)])
  const accts = bytes.slice(1).map((b) => decode.trader(b ?? null)).filter((t) => t !== null)
  const held = accts.flatMap((t) => t.positions.filter((p) => p.lots !== 0n).map((p) => ({ ...p, locked: t.subaccount > 0 })))
  const markets = [...new Set(held.map((p) => p.market))] as Address[]
  const mk = markets.length ? (await rpc.accounts(markets)).map((b) => decode.perpMarket(b ?? null)) : []
  const fd = mk.length ? (await rpc.accounts(mk.map((m) => m?.feed ?? markets[0]!))).map((b) => decode.feed(b ?? null)) : []
  const price = new Map(markets.map((m, i) => [m as string, fd[i] ? (fd[i]!.status === 2 ? fd[i]!.final_ppm : fd[i]!.price_ppm) : null]))
  let open = 0
  for (const p of held) {
    const ppm = price.get(p.market)
    if (ppm === null || ppm === undefined || !ppm) continue
    const now = (Math.abs(Number(p.lots)) * ppm) / 100
    open += (p.lots > 0n ? now - Number(p.quote) : Number(p.quote) - now) / UNITS.share
  }
  const collateral = accts.reduce((s, t) => s + Number(t.collateral), 0) / UNITS.share
  const feedOf = new Map(markets.map((m, i) => [m as string, fd[i] ?? null]))
  const rows: MomentumPosition[] = held.flatMap((p) => {
    const f = feedOf.get(p.market)
    if (!f) return []
    const gameId = new TextDecoder().decode(f.game_id).replace(/\0+$/, '')
    const contracts = Number(p.lots) / UNITS.lotsPerContract
    const entry = (Number(p.quote) * 100) / Math.abs(Number(p.lots)) / UNITS.ppm
    const ppm = price.get(p.market)
    const mark = ppm ? ppm / UNITS.ppm : null
    return [{ gameId, outcome: f.outcome, contracts, entry, mark, pnl: mark === null ? null : contracts * (mark - entry), locked: p.locked }]
  })
  if (watching !== wallet) return
  const cross = decode.trader(bytes[1] ?? null)
  current = { wallet, cash: Number(tokenAmount(bytes[0] ?? null)) / UNITS.share, collateral, trading: cross ? Number(cross.collateral) / UNITS.share : 0, account: !!cross, open, portfolio: collateral + open, positions: held.length, held: rows, sol: Number(lamports) / 1e9, at: Date.now() }
  subs.forEach((f) => f())
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void tick(), ms)
}

async function tick() {
  if (!watching || users <= 0) return
  try { await load(watching) } catch { /* devnet hiccup: keep the last figures */ }
  schedule(document.visibilityState === 'hidden' ? 30_000 : 12_000)
}

/** Read the balances again now (after a trade or a deposit). */
export function refreshBalances() { if (watching) schedule(0) }

// Money moved outside a game page (the top bar's Deposit): the open game re-reads its accounts.
const changed = new Set<() => void>()
export function onChainChange(f: () => void) {
  changed.add(f)
  return () => { changed.delete(f) }
}
export function chainChanged() { refreshBalances(); changed.forEach((f) => f()) }

export function useBalances(wallet: string | null, on = true): Balances | null {
  const b = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f) }, () => current, () => null)
  useEffect(() => {
    if (!wallet || !on) return
    users++
    if (watching !== wallet) { watching = wallet; current = null; subs.forEach((f) => f()) }
    schedule(0)
    return () => { users-- }
  }, [wallet, on])
  return b && b.wallet === wallet ? b : null
}
