'use client'

// Each action on the Swing and Perps screens as one devnet transaction, all from
// one trading account (the Perps cross account): Perps margin and Swing shares are
// paid from it and paid back into it, and a decided Swing window pays out on its
// own (the bot calls `settle`). Orders are signed by the one-tap session key when it
// holds the account's trading authority and the order fits its caps, else by
// Solflare. Kora (/api/relay) pays every fee and every account's rent, so neither
// the wallet nor the session key needs SOL. Only Deposit, Withdraw and one-tap's
// grant ask Solflare every time.

import { address, type Address, type Instruction } from '@solana/kit'
import { walk } from '@/lib/sim/book'
import { maxLeverage, swingFee, type PerpOrder, type Quote, type TriggerOn, type Window } from '@/lib/sim/exchange'
import type { FeedSet, Result } from '@/lib/sim/feed'
import {
  cancelConditionalIx, cancelOrdersIx, conditionalIx, createIsolatedIx, createTraderIx, delegateIx, depositIxs, faucetIxs, fundIsolatedIx, ISOLATED, MATCH_STEPS,
  perpOrderIx, swingOrderAcctIx, swingRedeemIx, swingSettleIx, withdrawIx, type ChainGame, type PerpsSide, type TriggerArg,
} from '@/lib/chain/game'
import { ata, ix, PDAS, transferSolIx, UNITS } from '@/lib/chain/programs'
import { send, tokenAmount, type Relay, type SendOpts, type Signer } from '@/lib/chain/send'
import { chainBook, windowOf } from '@/lib/chain/view'
import { decode } from '@/lib/chain/accounts'
import { relay, rpc } from '@/lib/client/chain'

export type Action =
  | { kind: 'perp'; order: PerpOrder }
  | { kind: 'close'; result: Result; share: number }
  | { kind: 'cancelOrder'; id: string }
  | { kind: 'cancelTrigger'; id: string }
  | { kind: 'tpsl'; result: Result; tp: number | null; sl: number | null }
  | { kind: 'trigger'; result: Result; on: TriggerOn; do: { kind: 'open'; side: 'long' | 'short'; size: number } | { kind: 'close' }; slippage: number }
  | { kind: 'lock'; result: Result; side: 'long' | 'short'; size: number; label: string }
  | { kind: 'closeIso'; id: string }
  | { kind: 'swingBuy'; w: Window; q: Quote; side: 'up' | 'down'; dollars: number }
  | { kind: 'swingSell'; w: Window; q: Quote; side: 'up' | 'down'; shares: number }
  | { kind: 'collect'; key: string }

export interface ChainEnv {
  cg: ChainGame
  fs: FeedSet
  wallet: Signer
  /** The session key's signer, when one-tap is on and can sign this order. */
  session: Signer | null
  /** Free collateral on the account, in dollars (what a new order can use). */
  free: number
}

const SHORT = (have: number) => `Not enough in your account: $${have.toFixed(2)} free. Tap Deposit at the top.`
const NONE = 'Deposit to start trading: tap Deposit at the top.'

/** Send through Kora when it's up; without it the signer pays its own fee. */
async function go(ixs: Instruction[], signer: Signer, o: SendOpts = {}, r?: Relay | null): Promise<string> {
  const via = r === undefined ? await relay() : r
  return send(rpc, ixs, signer, via ? { ...o, relay: via } : o)
}

export interface Done {
  message: string
  signature: string
  via: 'session' | 'wallet'
  /** Swing dollars paid in (+) or collected (-) for a window key. */
  cost?: { key: string; dollars: number }
  /** Swing shares bought (+) or sold (-) in a window. */
  shares?: { key: string; up: number; down: number }
  paid?: { key: string; dollars: number }
  fill?: { result: Result; what: string; size: number; price: number; product: 'perps' | 'swing' }
}

const sideOf = (cg: ChainGame, r: Result): PerpsSide => {
  const s = cg.sides.find((x) => x.addrs.result === r)
  if (!s?.market) throw new Error('This market isn’t open yet')
  return s
}

/** Room for every chunk of a big order in one transaction. */
const BIG = { computeUnits: 1_400_000 }
/** Chunks one transaction holds (each about 130k compute units at its step limit). */
const MAX_CHUNKS = 8

/**
 * A taking order as one or more place_order instructions. The program keeps every
 * fill of an instruction in a 32 KB heap, so one that walks many price levels runs
 * out of memory. Each chunk is capped at MATCH_STEPS steps and gets a fresh heap;
 * they all go in one transaction, so it is still one tap. The chunks split the size,
 * so together they never fill more than asked.
 */
export async function takeIxs(cg: ChainGame, s: PerpsSide, signer: Address, trader: Address, o: { side: 'buy' | 'sell'; contracts: number; price: number; reduceOnly?: boolean }): Promise<Instruction[]> {
  const b = chainBook(cg, s.addrs.result, null)
  const levels = o.side === 'buy' ? b.asks : b.bids
  let left = o.contracts, steps = 0
  for (const l of levels) { if (left <= 0) break; left -= l.size; steps++ }
  if (left > 0) steps += Math.ceil(left / Math.max(1, levels.at(-1)?.size ?? 1))
  const n = Math.min(MAX_CHUNKS, Math.max(1, Math.ceil(steps / (MATCH_STEPS - 6))))
  const each = Math.floor((o.contracts / n) * 100) / 100
  const out: Instruction[] = []
  for (let i = 0; i < n; i++) {
    const size = i === n - 1 ? Math.round((o.contracts - each * (n - 1)) * 100) / 100 : each
    if (size > 0) out.push(await perpOrderIx(s, signer, trader, { ...o, contracts: size, kind: 'ImmediateOrCancel', matchLimit: MATCH_STEPS }))
  }
  return out
}

/**
 * What a taking order really filled: the account's position on the market after,
 * less before. A market order fills only what the book holds inside the program's
 * price band (20¢ either side of the index at 5x), so a big one can fill in part.
 */
async function filled(trader: Address, market: Address, before: bigint): Promise<number | null> {
  try {
    const t = decode.trader(await rpc.account(trader))
    const now = t?.positions.find((p) => p.market === market)?.lots ?? 0n
    return Number(now - before) / 100
  } catch { return null }
}

/** A worst price for a taking order: walk the book for the size, then a cent of room. */
function worst(cg: ChainGame, r: Result, buy: boolean, size: number): number {
  const b = chainBook(cg, r, null)
  const levels = buy ? b.asks : b.bids
  if (!levels.length) throw new Error('No one is quoting this market right now')
  const w = walk(levels, size)
  return buy ? Math.min(0.999, w.worst + 0.01) : Math.max(0.001, w.worst - 0.01)
}

function eventTrigger(on: TriggerOn, period: number): TriggerArg {
  switch (on.kind) {
    case 'homeScores': return 'HomeScores'
    case 'awayScores': return 'AwayScores'
    case 'nextScoreBy': return { NextScoreBy: { away: on.side === 'away' } }
    case 'periodEnds': return { PeriodEnds: { period: Math.max(1, period) } }
    case 'scoreIs': return { ScoreIs: { home: on.home, away: on.away } }
  }
}

/** Run one action. Throws with the program's own words when it refuses. */
export async function runChain(e: ChainEnv, a: Action): Promise<Done> {
  const { cg } = e
  const holder = cg.holder
  if (!holder) throw new Error('Connect Solflare to trade.')
  const me = e.wallet.address
  const cross = holder.cross.addr
  const crossAcct = holder.cross.acct
  const r = await relay()
  // Without the relay the session key would need its own SOL, so the wallet signs instead.
  const useSession = !!(e.session && r && crossAcct?.position_authority === e.session.address)
  const signer = useSession ? e.session! : e.wallet
  const via: Done['via'] = useSession ? 'session' : 'wallet'
  const payer = r?.payer ?? signer.address
  const sendIt = (ixs: Instruction[], o: SendOpts = {}) => go(ixs, signer, o, r)
  const account = () => { if (!crossAcct) throw new Error(NONE) }

  const perps = async (ixs: (signer: Address) => Promise<Instruction[]>, what: Done['fill'], need = 0): Promise<Done> => {
    account()
    if (need > 0 && need > e.free + 1e-9) throw new Error(SHORT(e.free))
    const signature = await sendIt(await ixs(signer.address), BIG)
    return { message: 'Sent', signature, via, fill: what }
  }

  switch (a.kind) {
    case 'perp': {
      const o = a.order
      const s = sideOf(cg, o.result)
      const buy = o.side === 'buy'
      const kind = o.type === 'limit' ? (o.postOnly ? 'PostOnly' : 'Limit') : 'ImmediateOrCancel'
      const price = o.type === 'limit' ? o.price! : o.limit ?? worst(cg, o.result, buy, o.size)
      const done = await perps(async (signer) => {
        const out = kind === 'ImmediateOrCancel'
          ? await takeIxs(cg, s, signer, cross, { side: o.side, contracts: o.size, price, reduceOnly: o.reduceOnly })
          : [await perpOrderIx(s, signer, cross, { side: o.side, contracts: o.size, price, kind, reduceOnly: o.reduceOnly })]
        const close = { buy: !buy, contracts: 0, slippage: 0, reduceOnly: true }
        if (o.tp) out.push(await conditionalIx(s, signer, cross, { TakeProfit: { price_ppm: Math.round(o.tp * 1e6) } }, close))
        if (o.sl) out.push(await conditionalIx(s, signer, cross, { StopLoss: { price_ppm: Math.round(o.sl * 1e6) } }, close))
        return out
      }, { result: o.result, what: o.what ?? `${buy ? 'Long' : 'Short'}`, size: buy ? o.size : -o.size, price, product: 'perps' },
      // Margin as the program counts it (notional over the size's leverage), plus room for the fee and the price moving.
      o.reduceOnly ? 0 : (o.size * price / maxLeverage(o.size)) * 1.1)
      if (o.type === 'limit') return { ...done, message: 'Order placed' }
      const before = crossAcct?.positions.find((p) => p.market === s.addrs.market)?.lots ?? 0n
      const got = await filled(cross, s.addrs.market, before)
      if (got === null) return { ...done, message: 'Order sent' }
      const n = Math.abs(got)
      if (n < 0.005) return { ...done, message: 'Nothing filled: no quotes inside the price limit.', fill: undefined }
      const part = n < o.size - 0.005
      return {
        ...done,
        message: part ? `Filled ${n.toLocaleString()} of ${o.size.toLocaleString()}. The book had no more inside the price band.` : `Filled ${n.toLocaleString()}`,
        fill: done.fill ? { ...done.fill, size: got } : undefined,
      }
    }
    case 'close': {
      const s = sideOf(cg, a.result)
      const p = crossAcct?.positions.find((x) => x.market === s.addrs.market && x.lots !== 0n)
      if (!p) throw new Error('No position.')
      const buy = p.lots < 0n
      const size = (Math.abs(Number(p.lots)) / 100) * a.share
      const price = worst(cg, a.result, buy, size)
      return perps(async (signer) => takeIxs(cg, s, signer, cross, { side: buy ? 'buy' : 'sell', contracts: size, price, reduceOnly: true }),
        { result: a.result, what: a.share < 1 ? 'Reduce' : 'Close', size: buy ? size : -size, price, product: 'perps' })
    }
    case 'cancelOrder': {
      const [r, id] = a.id.split(':') as [Result, string]
      const s = sideOf(cg, r)
      return { ...(await perps(async (signer) => [await cancelOrdersIx(s, signer, cross, [BigInt(id)])], undefined)), message: 'Cancelled' }
    }
    case 'cancelTrigger': {
      const [r, id] = a.id.split(':') as [Result, string]
      const s = sideOf(cg, r)
      return { ...(await perps(async (signer) => [await cancelConditionalIx(s, signer, cross, Number(id))], undefined)), message: 'Trigger cancelled' }
    }
    case 'tpsl': {
      const s = sideOf(cg, a.result)
      const p = crossAcct?.positions.find((x) => x.market === s.addrs.market && x.lots !== 0n)
      if (!p) throw new Error('No position.')
      const old = crossAcct!.conditionals.filter((c) => c.active && c.market === s.addrs.market && (c.trigger === 1 || c.trigger === 2))
      const close = { buy: p.lots < 0n, contracts: 0, slippage: 0, reduceOnly: true }
      return { ...(await perps(async (signer) => [
        ...(await Promise.all(old.map((c) => cancelConditionalIx(s, signer, cross, c.id)))),
        ...(a.tp ? [await conditionalIx(s, signer, cross, { TakeProfit: { price_ppm: Math.round(a.tp * 1e6) } }, close)] : []),
        ...(a.sl ? [await conditionalIx(s, signer, cross, { StopLoss: { price_ppm: Math.round(a.sl * 1e6) } }, close)] : []),
      ], undefined)), message: 'TP / SL set' }
    }
    case 'trigger': {
      const s = sideOf(cg, a.result)
      const p = crossAcct?.positions.find((x) => x.market === s.addrs.market && x.lots !== 0n)
      const t = eventTrigger(a.on, s.feed?.period ?? 1)
      const args = a.do.kind === 'close'
        ? { buy: (p?.lots ?? 0n) < 0n, contracts: 0, slippage: a.slippage, reduceOnly: true }
        : { buy: a.do.side === 'long', contracts: a.do.size, slippage: a.slippage, reduceOnly: false }
      if (a.do.kind === 'close' && !p) throw new Error('No position to close.')
      return { ...(await perps(async (signer) => [await conditionalIx(s, signer, cross, t, args)], undefined)), message: 'Trigger set' }
    }
    case 'lock': {
      account()
      const s = sideOf(cg, a.result)
      const buy = a.side === 'long'
      const b = chainBook(cg, a.result, null)
      const w = walk(buy ? b.asks : b.bids, a.size)
      if (w.filled < 0.01) throw new Error('Nothing to fill.')
      const worstCase = buy ? w.filled * w.avg : w.filled * (1 - w.avg)
      // Collateral covers the worst case at full time, plus a percent for funding and fees.
      const collateral = Math.ceil((worstCase + w.notional * 0.01) * 100) / 100
      if (collateral > e.free + 1e-9) throw new Error(SHORT(e.free))
      const free = holder.isolated.find((i) => !i.acct || (i.acct.positions.every((p) => p.lots === 0n) && i.acct.collateral === 0n))
      if (!free) throw new Error(`All ${ISOLATED} isolated accounts are in use. Close one first.`)
      const ixs: Instruction[] = []
      if (!free.acct) ixs.push(await createIsolatedIx(signer.address, payer, cross, free.addr, free.sub))
      ixs.push(await fundIsolatedIx(signer.address, cross, free.addr, collateral))
      ixs.push(...(await takeIxs(cg, s, signer.address, free.addr, { side: buy ? 'buy' : 'sell', contracts: w.filled, price: buy ? Math.min(0.999, w.worst + 0.01) : Math.max(0.001, w.worst - 0.01) })))
      ixs.push(await ix('perps', 'mark_covered', { market: s.addrs.market, trader: free.addr }))
      const signature = await sendIt(ixs, BIG)
      return { message: 'Locked, covered', signature, via, fill: { result: a.result, what: a.label, size: buy ? w.filled : -w.filled, price: w.avg, product: 'perps' } }
    }
    case 'closeIso': {
      const sub = Number(a.id.split(':')[1])
      const iso = holder.isolated.find((i) => i.sub === sub)
      const p = iso?.acct?.positions.find((x) => x.lots !== 0n)
      const s = cg.sides.find((x) => x.addrs.market === p?.market)
      if (!iso || !p || !s) throw new Error('Gone.')
      const buy = p.lots < 0n
      const size = Math.abs(Number(p.lots)) / 100
      const price = worst(cg, s.addrs.result, buy, size)
      // An isolated account made before one-tap was on still answers to the wallet alone.
      const who = iso.acct?.position_authority === signer.address || iso.acct?.authority === signer.address ? signer : e.wallet
      const signature = await go([
        ...(await takeIxs(cg, s, who.address, iso.addr, { side: buy ? 'buy' : 'sell', contracts: size, price, reduceOnly: true })),
        await ix('perps', 'sweep_isolated', { caller: who.address, cross, isolated: iso.addr }),
      ], who, BIG, r)
      return { message: 'Closed', signature, via: who === signer ? via : 'wallet', fill: { result: s.addrs.result, what: 'Close Lock profit', size: buy ? size : -size, price, product: 'perps' } }
    }
    case 'swingBuy': {
      account()
      const win = windowOf(cg, a.w)
      if (!win?.market) throw new Error('This window isn’t open yet.')
      if (a.q.paused) throw new Error(a.q.reason ?? 'Paused.')
      const p = a.side === 'up' ? a.q.up.ask : a.q.down.ask
      const shares = Math.floor(a.dollars / (p + swingFee(1, p)))
      if (shares < 1) throw new Error(`One share costs about $${(p + swingFee(1, p)).toFixed(2)}.`)
      const cost = shares * p + swingFee(shares, p)
      if (cost > e.free + 1e-9) throw new Error(SHORT(e.free))
      const signature = await sendIt([await swingOrderAcctIx(win, signer.address, payer, me, { action: 'buy', outcome: a.side, cents: Math.round(p * 100), shares })])
      const key = `${win.result}:${win.addrs.start}`
      return { message: `${shares.toLocaleString()} ${a.side === 'up' ? 'Up' : 'Down'} at up to ${Math.round(p * 100)}¢`, signature, via, cost: { key, dollars: cost }, shares: { key, up: a.side === 'up' ? shares : 0, down: a.side === 'down' ? shares : 0 }, fill: { result: a.w.result, what: `Buy ${a.side === 'up' ? 'Up' : 'Down'}`, size: shares, price: p, product: 'swing' } }
    }
    case 'swingSell': {
      account()
      const win = windowOf(cg, a.w)
      if (!win?.market) throw new Error('This window isn’t open yet.')
      if (a.q.paused) throw new Error(a.q.reason ?? 'Paused.')
      const held = a.side === 'up' ? win.held.up : win.held.down
      const shares = Math.floor(Math.min(a.shares, held))
      if (shares < 1) throw new Error('Nothing to sell (whole shares only).')
      const p = a.side === 'up' ? a.q.up.bid : a.q.down.bid
      const signature = await sendIt([await swingOrderAcctIx(win, signer.address, payer, me, { action: 'sell', outcome: a.side, cents: Math.round(p * 100), shares })])
      const key = `${win.result}:${win.addrs.start}`
      return { message: `Sold ${shares} at ${Math.round(p * 100)}¢`, signature, via, cost: { key, dollars: -(shares * p - swingFee(shares, p)) }, shares: { key, up: a.side === 'up' ? -shares : 0, down: a.side === 'down' ? -shares : 0 }, fill: { result: a.w.result, what: `Sell ${a.side === 'up' ? 'Up' : 'Down'}`, size: -shares, price: p, product: 'swing' } }
    }
    case 'collect': {
      // Payouts are automatic; this is the manual fallback if the bot hasn't got to it yet.
      const win = cg.windows.find((x) => `${x.result}:${x.addrs.start}` === a.key)
      if (!win?.market) throw new Error('Gone.')
      const st = win.market.status
      if (st === 0) throw new Error('This window hasn’t been decided yet.')
      const value = (up: number, down: number) => (st === 1 ? up : st === 2 ? down : (up + down) / 2)
      const ixs: Instruction[] = []
      let paid = 0
      if (crossAcct && win.held.up + win.held.down + win.credit.usdc > 0) {
        ixs.push(await swingSettleIx(win.addrs.market, win.market, me, signer.address))
        paid += value(win.held.up, win.held.down) + win.credit.usdc
      }
      // Shares from an older wallet-paid trade sit in the wallet and only it can redeem them.
      const legacy = win.wallet.up + win.wallet.down > 0
      if (legacy) { ixs.push(await swingRedeemIx(win, me, win.wallet.up, win.wallet.down)); paid += value(win.wallet.up, win.wallet.down) }
      if (!ixs.length) throw new Error('Nothing to collect.')
      const who = legacy ? e.wallet : signer
      const signature = await go(ixs, who, {}, r)
      return { message: `Collected $${paid.toFixed(2)}`, signature, via: who === signer ? via : 'wallet', paid: { key: a.key, dollars: paid } }
    }
  }
}

// --- The account itself (the top bar's Deposit, on any page) ---------------------------------

/** gUSDC from the wallet into the trading account, making the account on the first deposit. */
export async function deposit(wallet: Signer, dollars: number): Promise<string> {
  if (!(dollars > 0)) throw new Error('Enter an amount.')
  const me = wallet.address
  const cross = await PDAS.trader(me, 0, 0)
  const [ataBytes, crossBytes] = await rpc.accounts([await ata(me), cross])
  const have = Number(tokenAmount(ataBytes ?? null)) / UNITS.share
  if (dollars > have + 1e-9) throw new Error(`Your wallet holds $${have.toFixed(2)} of gUSDC. Get test gUSDC below.`)
  const r = await relay()
  return go(await depositIxs(me, cross, dollars, !crossBytes, r?.payer ?? me), wallet, {}, r)
}

/** gUSDC from the trading account back to the wallet. Refused if open positions need it as margin. */
export async function withdraw(wallet: Signer, dollars: number): Promise<string> {
  if (!(dollars > 0)) throw new Error('Enter an amount.')
  const cross = await PDAS.trader(wallet.address, 0, 0)
  if (!(await rpc.account(cross))) throw new Error('Nothing deposited yet.')
  return go([await withdrawIx(wallet.address, cross, dollars)], wallet)
}

/** The faucet's test gUSDC (once a day per wallet), straight into the trading account: one approval. */
export async function faucet(wallet: Signer): Promise<{ signature: string; dollars: number }> {
  const me = wallet.address
  const cross = await PDAS.trader(me, 0, 0)
  const [cfgBytes, crossBytes] = await rpc.accounts([await PDAS.gusdcConfig(), cross])
  const cfg = decode.gusdcConfig(cfgBytes ?? null)
  const dollars = cfg ? Number(cfg.faucet_amount) / UNITS.share : 0
  const r = await relay()
  const payer = r?.payer ?? me
  const ixs = await faucetIxs(me, payer)
  if (dollars > 0) ixs.push(...(await depositIxs(me, cross, dollars, !crossBytes, payer)))
  return { signature: await go(ixs, wallet, {}, r), dollars }
}

/**
 * One-tap on chain: hand the trading account (and any Lock profit accounts) to the session
 * key, opening the account first if need be, in one Solflare approval. With Kora up the key
 * needs no SOL; without it, it gets a little for its own fees.
 */
export async function grantSession(wallet: Signer, key: string): Promise<string> {
  const me = wallet.address
  const k = address(key)
  const traders = [await PDAS.trader(me, 0, 0), ...(await Promise.all(Array.from({ length: ISOLATED }, (_, i) => PDAS.trader(me, 0, i + 1))))]
  const bytes = await rpc.accounts(traders)
  const r = await relay()
  const ixs: Instruction[] = []
  if (!bytes[0]) ixs.push(await createTraderIx(me, r?.payer ?? me, traders[0]!))
  for (let i = 0; i < traders.length; i++) if (i === 0 || bytes[i]) ixs.push(await delegateIx(me, traders[i]!, k))
  if (!r) ixs.push(transferSolIx(me, k, 20_000_000n))
  return go(ixs, wallet, {}, r)
}
