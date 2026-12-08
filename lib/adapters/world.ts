// SERVER-ONLY. World (world.xyz), read entirely from Solana: no API key and no
// World endpoint. Layout per github.com/chainstacklabs/world-xyz-research, checked
// on mainnet 2026-12-01.
//
//  - A market is a 320-byte account of the prediCt program; its YES and NO mints
//    sit at offsets 72 and 104.
//  - Outcome mints are Token-2022 with the market's name in on-chain metadata, so
//    a wallet's World positions are just its token balances.
//  - No live quote is posted on chain. `lastTrade` prices a market from its most
//    recent on-chain fill and is always labelled as a last trade.
//  - The chain doesn't hold a game's date. See parseWorldName / lib/server/live.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { getBase58Decoder } from '@solana/kit'
import { parseWorldName, type WorldName } from '../matching/match'
import { env } from '../server/env'
import { getJson, RateGate, UpstreamError } from '../server/http'

export const WORLD_PROGRAM = 'prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM'
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const CASH = 'CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const DOLLARS = new Set([CASH, USDC])
const UNIT = 1_000_000
const b58 = getBase58Decoder()
export const WORLD_URL = 'https://world.xyz'

// The public endpoint allows 40 calls of one method per 10s.
const gate = new RateGate(env.rpcIsPublic ? 340 : 60, 400)

async function rpc<T>(method: string, params: unknown[], schema: z.ZodType<T>, timeoutMs = 20_000): Promise<T> {
  const envelope = z.looseObject({ result: z.unknown().optional(), error: z.looseObject({ code: z.number().optional(), message: z.string().optional() }).optional() })
  for (let attempt = 0; ; attempt++) {
    try {
      const body = await gate.run(() => getJson(env.rpcUrl, envelope, {
        method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params }, timeoutMs,
      }))
      if (body.error) throw new UpstreamError(`Solana RPC: ${body.error.message ?? 'error'}`, body.error.code === -32005 ? 429 : 400)
      const parsed = schema.safeParse(body.result)
      if (!parsed.success) throw new UpstreamError(`Solana RPC ${method} changed shape`, 200)
      return parsed.data
    } catch (e) {
      const busy = e instanceof UpstreamError && (e.status === 429 || e.status === 0 || e.status >= 500)
      if (!busy || attempt >= 2) throw e
    }
  }
}

export interface WorldMarket {
  market: string
  yesMint: string
  noMint: string
  name: WorldName
}

// ── Catalog ──────────────────────────────────────────────

/** Mint names never depend on the viewer and rarely change, so they survive a restart. */
interface DiskCache { names: Record<string, string>; created: Record<string, number> }
const CACHE_FILE = path.join(process.cwd(), '.cache', 'world.json')

function loadCache(): DiskCache {
  try {
    return z.object({ names: z.record(z.string(), z.string()), created: z.record(z.string(), z.number()) })
      .parse(JSON.parse(readFileSync(CACHE_FILE, 'utf8')))
  } catch {
    return { names: {}, created: {} }
  }
}

const g = globalThis as unknown as { __worldCache?: DiskCache }
const cache = (g.__worldCache ??= loadCache())
let saveTimer: ReturnType<typeof setTimeout> | null = null
function save() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
      writeFileSync(`${CACHE_FILE}.tmp`, JSON.stringify(cache))
      renameSync(`${CACHE_FILE}.tmp`, CACHE_FILE)
    } catch { /* read-only disk: memory only */ }
  }, 2_000)
  saveTimer.unref?.()
}

const programAccounts = z.array(z.looseObject({ pubkey: z.string(), account: z.looseObject({ data: z.tuple([z.string(), z.string()]) }) }))
const mintAccounts = z.looseObject({
  value: z.array(z.looseObject({
    data: z.looseObject({
      parsed: z.looseObject({
        info: z.looseObject({
          supply: z.string(),
          extensions: z.array(z.looseObject({ extension: z.string(), state: z.unknown() })).optional(),
        }),
      }),
    }),
  }).nullable()),
})
const metaState = z.looseObject({ name: z.string() })

const chunk = <T>(list: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n))

/** Every open World market on a game this app covers. `all` is every outcome mint, for counting the rest. */
export async function fetchCatalog(): Promise<{ markets: WorldMarket[]; allMints: Set<string> }> {
  const accounts = await rpc('getProgramAccounts', [WORLD_PROGRAM, {
    encoding: 'base64', filters: [{ dataSize: 320 }], dataSlice: { offset: 72, length: 64 },
  }], programAccounts, 45_000)
  const rows = accounts.map((a) => {
    const b = Buffer.from(a.account.data[0], 'base64')
    return { market: a.pubkey, yesMint: b58.decode(b.subarray(0, 32)), noMint: b58.decode(b.subarray(32, 64)) }
  })
  const unknown = rows.filter((r) => !(r.yesMint in cache.names)).map((r) => r.yesMint)
  for (const batch of chunk(unknown, 100)) {
    const res = await rpc('getMultipleAccounts', [batch, { encoding: 'jsonParsed' }], mintAccounts)
    batch.forEach((mint, i) => {
      const ext = res.value[i]?.data.parsed.info.extensions?.find((e) => e.extension === 'tokenMetadata')
      const meta = metaState.safeParse(ext?.state)
      if (meta.success) cache.names[mint] = meta.data.name
    })
    save()
  }
  const live = new Set(rows.map((r) => r.yesMint))
  for (const mint of Object.keys(cache.names)) if (!live.has(mint)) { delete cache.names[mint]; delete cache.created[mint] }

  const markets: WorldMarket[] = []
  for (const r of rows) {
    const name = parseWorldName(cache.names[r.yesMint] ?? '')
    if (name) markets.push({ ...r, name })
  }
  return { markets, allMints: new Set(rows.flatMap((r) => [r.yesMint, r.noMint])) }
}

const signatures = z.array(z.looseObject({ signature: z.string(), blockTime: z.number().nullable(), err: z.unknown() }))

/** Unix ms the market was created (its first transaction), cached for good. */
export async function createdAt(m: WorldMarket): Promise<number | null> {
  const known = cache.created[m.yesMint]
  if (known) return known
  const list = await rpc('getSignaturesForAddress', [m.market, { limit: 1000 }], signatures)
  const first = list.at(-1)
  // A full page means the first transaction is further back: unknown, not "recent".
  if (!first?.blockTime || list.length >= 1000) return null
  cache.created[m.yesMint] = first.blockTime * 1000
  save()
  return first.blockTime * 1000
}

export const knownCreatedAt = (m: WorldMarket): number | null => cache.created[m.yesMint] ?? null

/** YES supply per market: each share is one dollar of collateral locked. */
export async function fetchOpenInterest(markets: WorldMarket[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (const batch of chunk(markets, 100)) {
    const res = await rpc('getMultipleAccounts', [batch.map((m) => m.yesMint), { encoding: 'jsonParsed' }], mintAccounts)
    batch.forEach((m, i) => {
      const supply = res.value[i]?.data.parsed.info.supply
      if (supply !== undefined) out.set(m.yesMint, Number(supply) / UNIT)
    })
  }
  return out
}

// ── Fills ────────────────────────────────────────────────

const tokenBalance = z.looseObject({
  mint: z.string(), owner: z.string().optional(), uiTokenAmount: z.looseObject({ amount: z.string() }),
})
export const txSchema = z.looseObject({
  blockTime: z.number().nullable(),
  meta: z.looseObject({ err: z.unknown(), preTokenBalances: z.array(tokenBalance).nullish(), postTokenBalances: z.array(tokenBalance).nullish() }).nullable(),
  transaction: z.looseObject({ message: z.looseObject({ accountKeys: z.array(z.looseObject({ pubkey: z.string(), signer: z.boolean() })) }) }),
}).nullable()
export type WorldTx = z.infer<typeof txSchema>

export interface Fill {
  /** Price of YES, before the fee, 0..1. */
  yesPrice: number
  /** The trader, what they got (+) or gave (-), and the dollars that left (-) or reached (+) them. */
  trader: string
  side: 'yes' | 'no'
  shares: number
  dollars: number
  at: number
}

/**
 * Read one fill out of a transaction's token balance changes. The trader signs;
 * the maker doesn't. The maker either mints a YES+NO set and keeps the other
 * side (it then pays 1 - price per share) or trades the same side from
 * inventory (price per share). Anything that isn't cleanly one of those is
 * not priced.
 */
export function readFill(tx: WorldTx, m: Pick<WorldMarket, 'yesMint' | 'noMint'>): Fill | null {
  if (!tx?.meta || tx.meta.err || !tx.blockTime) return null
  const delta = new Map<string, Map<string, number>>()
  const add = (list: z.infer<typeof tokenBalance>[] | null | undefined, sign: number) => {
    for (const b of list ?? []) {
      if (!b.owner) continue
      const own = delta.get(b.owner) ?? new Map<string, number>()
      own.set(b.mint, (own.get(b.mint) ?? 0) + sign * Number(b.uiTokenAmount.amount))
      delta.set(b.owner, own)
    }
  }
  add(tx.meta.preTokenBalances, -1)
  add(tx.meta.postTokenBalances, 1)

  const signers = new Set(tx.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey))
  const holders = [...delta].map(([owner, d]) => ({
    owner, yes: d.get(m.yesMint) ?? 0, no: d.get(m.noMint) ?? 0, cash: d.get(CASH) ?? 0,
    dollars: [...DOLLARS].reduce((n, mint) => n + (d.get(mint) ?? 0), 0),
  })).filter((h) => h.yes !== 0 || h.no !== 0)
  const trader = holders.filter((h) => signers.has(h.owner))
  const makers = holders.filter((h) => !signers.has(h.owner))
  if (trader.length !== 1 || makers.length !== 1) return null
  const t = trader[0]!, k = makers[0]!
  if ((t.yes !== 0) === (t.no !== 0)) return null
  const side = t.yes !== 0 ? 'yes' : 'no'
  const shares = Math.abs(side === 'yes' ? t.yes : t.no)
  const same = side === 'yes' ? k.yes : k.no
  const opposite = side === 'yes' ? k.no : k.yes
  let price: number
  if (opposite !== 0 && same === 0) price = 1 - Math.abs(k.cash) / shares
  else if (same !== 0 && opposite === 0) price = Math.abs(k.cash) / shares
  else return null
  if (!(price > 0 && price < 1)) return null
  return {
    yesPrice: side === 'yes' ? price : 1 - price, trader: t.owner, side,
    shares: (side === 'yes' ? t.yes : t.no) / UNIT, dollars: t.dollars / UNIT, at: tx.blockTime * 1000,
  }
}

const getTx = (signature: string) => rpc('getTransaction', [signature, {
  // World's fills are version 1 transactions.
  encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 1,
}], txSchema)

const FILL_LOOKBACK = 6
const lastSeen = new Map<string, { newest: string; fill: Fill | null }>()

/** The market's most recent readable fill. Re-reads only when something new has happened. */
export async function lastTrade(m: WorldMarket): Promise<Fill | null> {
  const list = (await rpc('getSignaturesForAddress', [m.yesMint, { limit: FILL_LOOKBACK }], signatures)).filter((s) => !s.err)
  const newest = list[0]?.signature
  if (!newest) return null
  const had = lastSeen.get(m.yesMint)
  if (had?.newest === newest) return had.fill
  let fill: Fill | null = null
  for (const s of list) {
    if (had?.fill && s.signature === had.newest) { fill = had.fill; break }
    fill = readFill(await getTx(s.signature), m)
    if (fill) break
  }
  if (lastSeen.size > 2_000) lastSeen.clear()
  lastSeen.set(m.yesMint, { newest, fill })
  return fill
}

const fillCache = new Map<string, Fill | null>()

/** The market's last few readable fills, newest first. Each transaction is read once. */
export async function recentFills(m: WorldMarket, limit = 8): Promise<(Fill & { signature: string })[]> {
  const list = (await rpc('getSignaturesForAddress', [m.yesMint, { limit }], signatures)).filter((s) => !s.err)
  const out: (Fill & { signature: string })[] = []
  for (const s of list) {
    const key = `${m.yesMint}:${s.signature}`
    let fill = fillCache.get(key)
    if (fill === undefined) {
      fill = readFill(await getTx(s.signature), m)
      if (fillCache.size > 4_000) fillCache.clear()
      fillCache.set(key, fill)
    }
    if (fill) out.push({ ...fill, signature: s.signature })
  }
  return out
}

// ── Wallet ───────────────────────────────────────────────

const tokenAccounts = z.looseObject({
  value: z.array(z.looseObject({
    pubkey: z.string(),
    account: z.looseObject({ data: z.looseObject({ parsed: z.looseObject({ info: z.looseObject({
      mint: z.string(), tokenAmount: z.looseObject({ amount: z.string() }),
    }) }) }) }),
  })),
})

export interface WorldHolding {
  tokenAccount: string
  mint: string
  shares: number
}

export async function fetchHoldings(wallet: string): Promise<WorldHolding[]> {
  const res = await rpc('getTokenAccountsByOwner', [wallet, { programId: TOKEN_2022 }, { encoding: 'jsonParsed' }], tokenAccounts)
  return res.value.flatMap((a) => {
    const { mint, tokenAmount } = a.account.data.parsed.info
    const shares = Number(tokenAmount.amount) / UNIT
    return shares > 0.01 ? [{ tokenAccount: a.pubkey, mint, shares }] : []
  })
}

const COST_LOOKBACK = 25
const costSeen = new Map<string, { newest: string; cost: number | null }>()

/**
 * What the wallet paid for the shares it still holds, fee included, from its own
 * fills (average cost). Null unless every trade is readable and they add up to
 * the balance: a partial history would show a profit nobody made.
 */
export async function costBasis(wallet: string, h: WorldHolding, m: WorldMarket): Promise<number | null> {
  const list = (await rpc('getSignaturesForAddress', [h.tokenAccount, { limit: COST_LOOKBACK }], signatures)).filter((s) => !s.err)
  const newest = list[0]?.signature
  if (!newest) return null
  const had = costSeen.get(h.tokenAccount)
  if (had?.newest === newest) return had.cost
  let cost: number | null = null
  if (list.length < COST_LOOKBACK) {
    const fills: (Fill | null)[] = []
    for (const s of [...list].reverse()) fills.push(readFill(await getTx(s.signature), m))
    cost = averageCost(fills.filter((f): f is Fill => f !== null && f.trader === wallet), h.mint === m.yesMint ? 'yes' : 'no', h.shares)
  }
  if (costSeen.size > 2_000) costSeen.clear()
  costSeen.set(h.tokenAccount, { newest, cost })
  return cost
}

export function averageCost(fills: Fill[], side: 'yes' | 'no', held: number): number | null {
  let shares = 0, cost = 0
  for (const f of fills) {
    if (f.side !== side) continue
    if (f.shares > 0) {
      // Paid in something other than dollars (SOL): the dollar cost isn't on this transaction.
      if (f.dollars >= 0) return null
      shares += f.shares
      cost += -f.dollars
    } else {
      if (shares <= 0) return null
      cost *= Math.max(0, 1 + f.shares / shares)
      shares = Math.max(0, shares + f.shares)
    }
  }
  return Math.abs(shares - held) < 0.02 ? cost : null
}
