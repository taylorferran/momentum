// One game on chain: the addresses of its Feeds, Perps markets and Swing
// windows, reading them in one round trip, and the instructions a trader sends.
// Shared by the browser and the bot. Client-safe.

import { getBase58Decoder, type Address, type Instruction } from '@solana/kit'
import type { Result } from '../sim/feed'
import {
  ata, CODERS, createAtaIx, GUSDC_MINT, ix, OUTCOME, pda, PDAS, PROGRAMS, RELAY_SIGNER, UNITS, type Remaining,
} from './programs'
import {
  decode, decodeBook, perpsLevels, type BookAcct, type ChainLevel, type FeedAcct, type PerpMarketAcct, type SplinesAcct,
  type SwingBalanceAcct, type SwingMarketAcct, type TraderAcct,
} from './accounts'
import { b64, DEVNET_RPC, DEVNET_RPC_2, endpoints, Rpc, tokenAmount } from './send'

export const WINDOW_S = 300
export const windowStart = (t: number, w = WINDOW_S) => Math.floor(t / w) * w

/** Portfolio 0 is every trader's own: subaccount 0 is cross margin, 1..ISOLATED are isolated. */
export const ISOLATED = 4

export interface ResultAddrs { result: Result; outcome: number; feed: Address; market: Address; splines: Address }

export async function resultAddrs(gameId: string, results: Result[]): Promise<ResultAddrs[]> {
  return Promise.all(results.map(async (r) => {
    const feed = await PDAS.feed(gameId, OUTCOME[r])
    const market = await PDAS.perpsMarket(feed)
    return { result: r, outcome: OUTCOME[r], feed, market, splines: await PDAS.splines(market) }
  }))
}

export interface SwingAddrs { market: Address; up: Address; down: Address; start: number }

export async function swingAddrs(feed: Address, start: number): Promise<SwingAddrs> {
  const market = await PDAS.swingMarket(feed, start)
  const [up, down] = await Promise.all([pda(PROGRAMS.swing, ['up', market]), pda(PROGRAMS.swing, ['down', market])])
  return { market, up, down, start }
}

export interface PerpsSide {
  addrs: ResultAddrs
  feed: FeedAcct | null
  market: PerpMarketAcct | null
  book: BookAcct | null
  splines: SplinesAcct | null
  levels: { bids: ChainLevel[]; asks: ChainLevel[] }
  /** Trader accounts a taker passes so matching can reach every maker. */
  makers: Address[]
  /** Spline owners' positions, lots (positive long). */
  owners: Map<string, bigint>
}

export interface SwingWindow {
  result: Result
  addrs: SwingAddrs
  market: SwingMarketAcct | null
  book: BookAcct | null
  /** This wallet's Up and Down shares, everywhere: held for its trading account plus any in the wallet. */
  up: number
  down: number
  /** Shares held for the trading account (bought with place_order_acct); `settle` pays them out. */
  held: { up: number; down: number }
  /** Shares in the wallet's own token accounts (an older wallet-paid trade); redeemed with Collect. */
  wallet: { up: number; down: number }
  /** Money credited to the wallet's balance in this window (as a maker, or a sale not yet paid). */
  credit: { usdc: number; up: number; down: number }
}

export interface Holder {
  wallet: Address
  usdc: number
  sol: number
  cross: { addr: Address; acct: TraderAcct | null }
  isolated: { addr: Address; sub: number; acct: TraderAcct | null }[]
}

export interface ChainGame {
  slot: number
  now: number
  sides: PerpsSide[]
  windows: SwingWindow[]
  holder: Holder | null
}

/** Windows read for each result: the past few (to collect), the current one and the next. */
const PAST = 6

/**
 * Everything about one game on chain, and one wallet's share of it, in a few batched reads.
 * `results` are the Feeds to read (the share has a Feed but no Perps market); `swing` the
 * Feeds whose Swing windows to read, every one of `results` unless given.
 */
export async function readGame(rpc: Rpc, gameId: string, results: Result[], wallet: Address | null, now = Math.floor(Date.now() / 1000), swing: Result[] = results): Promise<ChainGame> {
  const addrs = await resultAddrs(gameId, results)
  const cur = windowStart(now)
  const starts = Array.from({ length: PAST + 2 }, (_, i) => cur + (1 - i) * WINDOW_S)
  const swings = await Promise.all(addrs.filter((a) => swing.includes(a.result)).flatMap((a) => starts.map(async (s) => ({ result: a.result, addrs: await swingAddrs(a.feed, s) }))))
  const isoAddrs = wallet ? await Promise.all(Array.from({ length: ISOLATED }, (_, i) => PDAS.trader(wallet, 0, i + 1))) : []
  const cross = wallet ? await PDAS.trader(wallet, 0, 0) : null
  const walletUsdc = wallet ? await ata(wallet) : null
  const swingAtas = wallet ? await Promise.all(swings.map(async (s) => [await ata(wallet, s.addrs.up), await ata(wallet, s.addrs.down), await PDAS.swingBalance(s.addrs.market, wallet)] as const)) : []

  const first: Address[] = [
    ...addrs.flatMap((a) => [a.feed, a.market, a.splines]),
    ...swings.map((s) => s.addrs.market),
    ...(wallet ? [cross!, ...isoAddrs, walletUsdc!] : []),
    ...swingAtas.flat(),
  ]
  const [slot, bytes, lamports] = await Promise.all([rpc.slot(), rpc.accounts(first), wallet ? rpc.lamports(wallet) : Promise.resolve(0n)])
  let k = 0
  const next = () => bytes[k++] ?? null
  const perps = addrs.map((a) => ({ a, feed: decode.feed(next()), market: decode.perpMarket(next()), splines: decode.splines(next()) }))
  const sm = swings.map((s) => ({ ...s, market: decode.swingMarket(next()) }))
  const holder: Holder | null = wallet ? {
    wallet, sol: Number(lamports) / 1e9,
    cross: { addr: cross!, acct: decode.trader(next()) },
    isolated: isoAddrs.map((addr, i) => ({ addr, sub: i + 1, acct: decode.trader(next()) })),
    usdc: Number(tokenAmount(next())) / UNITS.share,
  } : null
  const mine = swingAtas.map(() => ({ up: tokenAmount(next()), down: tokenAmount(next()), bal: decode.swingBalance(next()) }))

  // Second read: books, and the trader accounts of every spline owner (their room depends on what they hold).
  const splineOwners = [...new Set(perps.flatMap((p) => p.splines?.splines.filter((s) => s.active === 1).map((s) => s.owner) ?? []))]
  const second: Address[] = [
    ...perps.map((p) => p.market?.book ?? p.a.market),
    ...sm.map((s) => s.market?.book ?? s.addrs.market),
    ...splineOwners,
  ]
  const b2 = await rpc.accounts(second)
  const owners = new Map<string, TraderAcct | null>(splineOwners.map((o, i) => [o, decode.trader(b2[perps.length + sm.length + i] ?? null)]))

  const sides: PerpsSide[] = perps.map((p, i) => {
    const book = p.market ? decodeBook(b2[i] ?? null, slot) : null
    const held = new Map<string, bigint>()
    for (const [o, t] of owners) held.set(o, t?.positions.find((x) => x.market === p.a.market)?.lots ?? 0n)
    const lv = perpsLevels(book, p.splines, held, slot)
    return { addrs: p.a, feed: p.feed, market: p.market, book, splines: p.splines, levels: { bids: lv.bids, asks: lv.asks }, makers: [...lv.owners], owners: held }
  })
  const windows: SwingWindow[] = sm.map((s, i) => {
    const m = mine[i]
    const n = (x: bigint | undefined) => Number(x ?? 0n) / UNITS.share
    const held = { up: n(m?.bal?.up), down: n(m?.bal?.down) }
    const inWallet = { up: n(m?.up), down: n(m?.down) }
    return {
      result: s.result, addrs: s.addrs, market: s.market, book: s.market ? decodeBook(b2[perps.length + i] ?? null, slot) : null,
      up: held.up + inWallet.up, down: held.down + inWallet.down, held, wallet: inWallet,
      credit: { usdc: n(m?.bal?.usdc), up: 0, down: 0 },
    }
  })
  return { slot, now, sides, windows, holder }
}

// --- Perps instructions --------------------------------------------------------------

export const toTicks = (price: number) => Math.min(999, Math.max(1, Math.round(price * 1000)))
export const toLots = (contracts: number) => BigInt(Math.round(contracts * UNITS.lotsPerContract))

/** The trader accounts a taker on this market passes: makers on the book and the splines' owners, never the taker itself. */
export const makerAccounts = (side: PerpsSide, self: Address): Remaining[] =>
  side.makers.filter((m) => m !== self).slice(0, 12).map((address) => ({ address, writable: true }))

function trade(name: string, side: PerpsSide, signer: Address, trader: Address, args: Record<string, unknown>, remaining: Remaining[] = []) {
  if (!side.market) throw new Error('This market is not on chain yet')
  return ix('perps', name, { signer, market: side.addrs.market, feed: side.addrs.feed, book: side.market.book, splines: side.market.splines, trader }, args, remaining)
}

export interface PerpArgs {
  side: 'buy' | 'sell'
  contracts: number
  /** Limit price, or the worst price for a market order. */
  price: number
  kind: 'Limit' | 'PostOnly' | 'ImmediateOrCancel'
  reduceOnly?: boolean
  /** Most price steps this order may match (0: no limit). The program's 32 KB heap runs out past about 40. */
  matchLimit?: number
}

/** Price steps one place_order can match before the program runs out of heap (measured: 30 fits, 50 doesn't). */
export const MATCH_STEPS = 30

/** An order. Anything but post-only can take, so it carries the relay's co-signature (`RELAYER`). */
export const perpOrderIx = (side: PerpsSide, signer: Address, trader: Address, o: PerpArgs) => trade('place_order', side, signer, trader, {
  args: {
    side: o.side === 'buy' ? 'Buy' : 'Sell', price_ticks: toTicks(o.price), lots: toLots(o.contracts), kind: o.kind,
    reduce_only: !!o.reduceOnly, min_fill_lots: 0n, last_valid_slot: 0n, match_limit: o.matchLimit ?? 0, self_trade: 'DecrementTake',
  },
}, [...makerAccounts(side, trader), ...(o.kind === 'PostOnly' ? [] : [RELAY_SIGNER])])

export const cancelOrdersIx = (side: PerpsSide, signer: Address, trader: Address, ids: bigint[]) => trade('cancel_orders', side, signer, trader, { order_ids: ids })

export type TriggerArg =
  | { TakeProfit: { price_ppm: number } } | { StopLoss: { price_ppm: number } } | 'HomeScores' | 'AwayScores'
  | { NextScoreBy: { away: boolean } } | { PeriodEnds: { period: number } } | { ScoreIs: { home: number; away: number } }

/** Price triggers (take profit, stop loss) are free; the house writes event triggers and is paid their premium, so it rides along. */
export const isEventTrigger = (t: TriggerArg) => !(typeof t === 'object' && ('TakeProfit' in t || 'StopLoss' in t))

export const conditionalIx = (side: PerpsSide, signer: Address, trader: Address, trigger: TriggerArg, o: { buy: boolean; contracts: number; slippage: number; reduceOnly: boolean }) =>
  trade('place_conditional', side, signer, trader, {
    args: { trigger, side: o.buy ? 'Buy' : 'Sell', lots: toLots(o.contracts), slippage_ppm: Math.round(o.slippage * UNITS.ppm), reduce_only: o.reduceOnly },
  }, isEventTrigger(trigger) ? makerAccounts(side, trader) : [])

export const cancelConditionalIx = (side: PerpsSide, signer: Address, trader: Address, id: number) => trade('cancel_conditional', side, signer, trader, { id })

/** Open a trading account. `payer` funds its rent: the wallet, or the Kora fee payer. */
export const createTraderIx = (authority: Address, payer: Address, trader: Address, portfolio = 0, subaccount = 0) =>
  ix('perps', 'create_trader', { authority, payer, trader }, { portfolio, subaccount })

/** An isolated account opened by the cross account's owner or its trading key. */
export const createIsolatedIx = (signer: Address, payer: Address, cross: Address, isolated: Address, subaccount: number) =>
  ix('perps', 'create_isolated', { signer, payer, cross, isolated }, { subaccount })

export const fundIsolatedIx = (signer: Address, cross: Address, isolated: Address, dollars: number) =>
  ix('perps', 'fund_isolated', { authority: signer, cross, isolated }, { amount: BigInt(Math.round(dollars * UNITS.share)) })

export async function depositIxs(wallet: Address, trader: Address, dollars: number, create: boolean, payer: Address = wallet): Promise<Instruction[]> {
  const out: Instruction[] = []
  if (create) out.push(await createTraderIx(wallet, payer, trader))
  out.push(await ix('perps', 'deposit', { authority: wallet, trader, vault: await PDAS.perpsVault(), user_usdc: await ata(wallet) }, { amount: BigInt(Math.round(dollars * UNITS.share)) }))
  return out
}

export async function withdrawIx(wallet: Address, trader: Address, dollars: number): Promise<Instruction> {
  return ix('perps', 'withdraw', { authority: wallet, trader, vault: await PDAS.perpsVault(), user_usdc: await ata(wallet) }, { amount: BigInt(Math.round(dollars * UNITS.share)) })
}

export const delegateIx = (wallet: Address, trader: Address, to: Address) => ix('perps', 'delegate', { authority: wallet, trader }, { position_authority: to })

// --- Swing instructions --------------------------------------------------------------

async function swingAccounts(w: SwingWindow, user: Address) {
  const m = w.market
  if (!m) throw new Error('This window is not on chain yet')
  return {
    user, market: w.addrs.market, book: m.book, up_mint: m.up_mint, down_mint: m.down_mint, vault: m.vault, up_escrow: m.up_escrow, down_escrow: m.down_escrow,
    user_usdc: await ata(user), user_up: await ata(user, m.up_mint), user_down: await ata(user, m.down_mint),
  }
}

/** Token accounts a Swing trade needs, made if missing (the user pays a little rent once per window). */
export async function swingAtaIxs(w: SwingWindow, user: Address): Promise<Instruction[]> {
  if (!w.market) return []
  return [await createAtaIx(user, user, w.market.up_mint), await createAtaIx(user, user, w.market.down_mint)]
}

/** The SwingBalance accounts of the makers resting on the side a taker hits. */
export async function swingMakers(w: SwingWindow, user: Address, takerIsBid: boolean): Promise<Remaining[]> {
  const list = (takerIsBid ? w.book?.asks : w.book?.bids) ?? []
  const owners = [...new Set(list.map((o) => o.owner))].filter((o) => o !== user).slice(0, 8)
  return Promise.all(owners.map(async (o) => ({ address: await PDAS.swingBalance(w.addrs.market, o), writable: true })))
}

export interface SwingArgs {
  action: 'buy' | 'sell'
  outcome: 'up' | 'down'
  /** The token's own price in cents, 1..99. */
  cents: number
  shares: number
  kind: 'Limit' | 'PostOnly' | 'ImmediateOrCancel'
}

export async function swingOrderIx(w: SwingWindow, user: Address, o: SwingArgs): Promise<Instruction> {
  const accounts = await swingAccounts(w, user)
  const treasury = await treasuryOf()
  // Buy Up and Sell Down rest as bids; Buy Down and Sell Up as asks.
  const takerIsBid = (o.action === 'buy') === (o.outcome === 'up')
  return ix('swing', 'place_order', { ...accounts, treasury }, {
    args: {
      action: o.action === 'buy' ? 'Buy' : 'Sell', outcome: o.outcome === 'up' ? 'Up' : 'Down', price: Math.min(99, Math.max(1, Math.round(o.cents))),
      shares: BigInt(Math.floor(o.shares)), kind: o.kind, min_fill_shares: 0n, last_valid_slot: 0n, match_limit: 0, self_trade: 'DecrementTake',
    },
  }, [...(await swingMakers(w, user, takerIsBid)), ...(o.kind === 'PostOnly' ? [] : [RELAY_SIGNER])])
}

/**
 * A Swing order paid from (and paid back to) the owner's trading account. `actor` is the owner or
 * the account's trading key (the one-tap session key); `payer` funds the balance account's rent.
 */
export async function swingOrderAcctIx(w: SwingWindow, actor: Address, payer: Address, owner: Address, o: Omit<SwingArgs, 'kind'>): Promise<Instruction> {
  const m = w.market
  if (!m) throw new Error('This window is not on chain yet')
  const takerIsBid = (o.action === 'buy') === (o.outcome === 'up')
  return ix('swing', 'place_order_acct', {
    actor, payer, market: w.addrs.market, book: m.book, up_mint: m.up_mint, down_mint: m.down_mint, vault: m.vault, up_escrow: m.up_escrow, down_escrow: m.down_escrow,
    treasury: await treasuryOf(), trader: await PDAS.trader(owner, 0, 0), balance: await PDAS.swingBalance(w.addrs.market, owner),
    perps_config: await PDAS.perpsConfig(), perps_vault: await PDAS.perpsVault(),
  }, {
    args: {
      action: o.action === 'buy' ? 'Buy' : 'Sell', outcome: o.outcome === 'up' ? 'Up' : 'Down', price: Math.min(99, Math.max(1, Math.round(o.cents))),
      shares: BigInt(Math.floor(o.shares)), kind: 'ImmediateOrCancel', min_fill_shares: 0n, last_valid_slot: 0n, match_limit: 0, self_trade: 'DecrementTake',
    },
  }, [...(await swingMakers(w, owner, takerIsBid)), RELAY_SIGNER])
}

/** Anyone, once a window is decided: pay what `owner` holds in it into their trading account. */
export async function swingSettleIx(market: Address, m: SwingMarketAcct, owner: Address, caller: Address): Promise<Instruction> {
  return ix('swing', 'settle', {
    caller, market, up_mint: m.up_mint, down_mint: m.down_mint, vault: m.vault, up_escrow: m.up_escrow, down_escrow: m.down_escrow,
    balance: await PDAS.swingBalance(market, owner), trader: await PDAS.trader(owner, 0, 0),
    perps_config: await PDAS.perpsConfig(), perps_vault: await PDAS.perpsVault(),
  })
}

export async function swingRedeemIx(w: SwingWindow, user: Address, up: number, down: number): Promise<Instruction> {
  const a = await swingAccounts(w, user)
  return ix('swing', 'redeem', { user, market: a.market, up_mint: a.up_mint, down_mint: a.down_mint, vault: a.vault, user_usdc: a.user_usdc, user_up: a.user_up, user_down: a.user_down },
    { up_amount: BigInt(Math.round(up * UNITS.share)), down_amount: BigInt(Math.round(down * UNITS.share)) })
}

export async function swingClaimIx(w: SwingWindow, user: Address): Promise<Instruction> {
  const a = await swingAccounts(w, user)
  return ix('swing', 'claim', { user, market: a.market, vault: a.vault, up_escrow: a.up_escrow, down_escrow: a.down_escrow, user_usdc: a.user_usdc, user_up: a.user_up, user_down: a.user_down })
}

export async function swingCancelAllIx(w: SwingWindow, user: Address): Promise<Instruction> {
  const a = await swingAccounts(w, user)
  return ix('swing', 'cancel_all', { user, market: a.market, book: a.book, vault: a.vault, up_escrow: a.up_escrow, down_escrow: a.down_escrow, user_usdc: a.user_usdc, user_up: a.user_up, user_down: a.user_down })
}

let treasury: Address | null = null
/** The fee treasury both exchanges pay into, read once from the Swing config. */
export async function treasuryOf(rpc?: Rpc): Promise<Address> {
  if (treasury) return treasury
  rpc ??= new Rpc(endpoints(process.env.NEXT_PUBLIC_DEVNET_RPC_URL, [DEVNET_RPC_2, DEVNET_RPC]))
  const cfg = decode.swingConfig(await rpc.account(await PDAS.swingConfig()))
  if (!cfg) throw new Error('Swing is not initialised on devnet yet')
  treasury = cfg.treasury
  return treasury
}

// --- Faucet ------------------------------------------------------------------------

/** The day's faucet to the wallet's token account, which the faucet makes if missing; `payer` funds that rent. */
export async function faucetIxs(user: Address, payer: Address = user): Promise<Instruction[]> {
  return [await ix('gusdc', 'faucet', { user, payer, mint: GUSDC_MINT, to: await ata(user) })]
}

// --- Reading every trader (the keeper) ----------------------------------------------

/** Every SwingBalance in one window that still holds something: whom `settle` has yet to pay. */
export async function swingHolders(rpc: Rpc, market: Address): Promise<SwingBalanceAcct[]> {
  const disc = CODERS.swing.idl.accounts!.find((a) => a.name === 'SwingBalance')!.discriminator
  // Layout: 8-byte discriminator, owner (32), market (32), usdc, up, down (u64 each), bump.
  const r = await rpc.call<{ pubkey: Address; account: { data: [string, string] } }[]>('getProgramAccounts', [PROGRAMS.swing, {
    encoding: 'base64', commitment: 'confirmed',
    filters: [{ memcmp: { offset: 0, bytes: getBase58Decoder().decode(Uint8Array.from(disc)) } }, { memcmp: { offset: 40, bytes: market } }],
  }])
  return r.flatMap((x) => {
    const b = decode.swingBalance(b64(x.account.data[0]))
    return b && b.usdc + b.up + b.down > 0n ? [b] : []
  })
}

export async function allTraders(rpc: Rpc): Promise<{ address: Address; acct: TraderAcct }[]> {
  const disc = CODERS.perps.idl.accounts!.find((a) => a.name === 'Trader')!.discriminator
  const r = await rpc.call<{ pubkey: Address; account: { data: [string, string] } }[]>('getProgramAccounts', [PROGRAMS.perps, {
    encoding: 'base64', commitment: 'confirmed', filters: [{ memcmp: { offset: 0, bytes: getBase58Decoder().decode(Uint8Array.from(disc)) } }],
  }])
  return r.flatMap((x) => {
    const acct = decode.trader(b64(x.account.data[0]))
    return acct ? [{ address: x.pubkey, acct }] : []
  })
}
