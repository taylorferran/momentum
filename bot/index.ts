// The Momentum bot (docs/contracts.md §8): oracle, keeper and house in one
// process. It runs the live hub in-process (the same pollers the site uses),
// works out each game's Feed with lib/sim/feed.ts (the same function the browser
// shows), and on devnet:
//   oracle  publishes the median, the plays, halts and the final result
//   keeper  creates Feeds, Perps markets and Swing windows, records and resolves
//           windows, cranks funding, fires TP/SL and event triggers, liquidates, settles
//   house   quotes every Perps market through its spline and every Swing window
//
//   pnpm chain:setup    once
//   pnpm bot            then keep it running (status on http://localhost:3101)
//
// Each game has a Feed per result (Perps trades those) and one for the share, the
// game's one number (lib/sim/feed.ts). Swing windows open on the share; windows
// already open on a result are still resolved and paid out.
//
// Env: BOT_GAMES (comma-separated game ids; default: live games and those starting
// within BOT_LEAD_MIN, at most BOT_MAX_GAMES), SWING_RESULTS (default share),
// SWING_LEAD_MIN (Swing windows from this long before kickoff, default 15),
// BOT_TICK_MS, BOT_LIFESPAN_SLOTS, BOT_PORT (0 for none), DEVNET_RPC_URL.

process.env.DATA_MODE = 'live'

import { createServer } from 'node:http'
import type { Address, Instruction } from '@solana/kit'
import { adminKey, freshKey, roleKey, type Key } from './keys'
import { ata, createAccountIx, createAtaIx, ix, PDAS, PROGRAMS, transferSolIx, UNITS } from '../lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, Rpc, send, sleep } from '../lib/chain/send'
import { FEED_STATUS, type ConditionalAcct, type FeedAcct } from '../lib/chain/accounts'
import { SOURCE_LABEL, type Jump, type ScoreSeen } from '../lib/server/goals'
import {
  allTraders, makerAccounts, readGame, swingAtaIxs, swingCancelAllIx, swingClaimIx, swingHolders, swingOrderIx, swingRedeemIx, swingSettleIx, windowStart, WINDOW_S,
  type ChainGame, type PerpsSide, type SwingWindow,
} from '../lib/chain/game'
import { feeds, results as resultsOf, sigma as sigmaOf, type Feed, type FeedSet, type Result } from '../lib/sim/feed'
import { feedOf } from '../lib/sim/exchange'
import { perpsSpline, swingQuote, capFor, HOUSE } from '../lib/sim/house'
import { maxLeverage } from '../lib/sim/exchange'
import { joinSeries, valueAt } from '../lib/model/series'
import type { Game, Venue } from '../lib/model/types'

const rpc = new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC, DEVNET_RPC_2]), 7)
const LEAD_MIN = Number(process.env.BOT_LEAD_MIN ?? 120)
const MAX_GAMES = Number(process.env.BOT_MAX_GAMES ?? 3)
const ONLY = process.env.BOT_GAMES?.split(',').map((s) => s.trim()).filter(Boolean) ?? null
const SWING_RESULTS = new Set((process.env.SWING_RESULTS ?? 'share').split(','))
/**
 * Swing windows open from this many minutes before kickoff. Each window costs
 * the keeper about 0.034 SOL of rent (its book, mints and vaults): a window every
 * 5 minutes on the share is about 0.4 SOL an hour a game.
 */
const SWING_LEAD_MIN = Number(process.env.SWING_LEAD_MIN ?? 15)
const SOL = 1_000_000_000n
const VENUES: Venue[] = ['world', 'polymarket', ...(process.env.SHOW_KALSHI === 'false' ? [] : ['kalshi' as const])]
const BITS: Record<string, number> = { world: 1, polymarket: 2, kalshi: 4 }
const PORTFOLIO = { house: 1, backstop: 9 }
/**
 * Quotes expire after this many slots unless requoted. The spec's 75 (about 30 s)
 * assumes a paid RPC; on the public devnet endpoint a rate-limited pass can take
 * longer than that, so the default is 250 (about 100 s). BOT_LIFESPAN_SLOTS sets it.
 */
const LIFESPAN = BigInt(process.env.BOT_LIFESPAN_SLOTS ?? Math.max(HOUSE.lifespanSlots, 250))
/** One pass over every game. The public devnet RPC allows about 10 requests a second per IP. */
const TICK_MS = Number(process.env.BOT_TICK_MS ?? 5_000)
/** At most one attempt per key every `s` seconds, so work that waits on the next publish isn't retried every pass. */
const tried = new Map<string, number>()
const due = (key: string, s: number) => {
  const t = Date.now()
  if ((tried.get(key) ?? 0) > t - s * 1000) return false
  tried.set(key, t)
  // Keys are per window and per market: drop the old ones so a bot left running for days doesn't grow.
  if (tried.size > 5_000) for (const [k, at] of tried) if (at < t - 3_600_000) tried.delete(k)
  return true
}
const WARMUP_S = 60

interface Watched {
  id: string
  stop: () => void
  /** Plays already sent, per result (the Feed's play_seq once caught up). */
  plays: Map<Result, number>
  lastPublish: Map<Result, { t: number; price: number }>
  lastSpline: Map<Result, { t: number; mid: number }>
  lastQuote: Map<string, string>
  settled: boolean
  finalAt: number | null
  /** The last read of the game's accounts, for the keeper. */
  cg: ChainGame | null
  /** When the hub started watching: venue prices take a little while to arrive, so no halts before then. */
  since: number
  /** A price jump halted the Feeds: no publishing until then (unix s). */
  holdUntil: number
  /** When the fast path last published a goal (ms). */
  lastGoalAt: number
}

interface Ctx { admin: Key; oracle: Key; keeper: Key; house: Key; houseTrader: Address; backstop: Address; keeperUsdc: Address }

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
const status: Record<string, unknown> = { started: new Date().toISOString(), games: {} }

/**
 * Send and wait. `fast` is for the routine stream (publishes, quotes): no
 * simulation and no waiting, so the public devnet RPC isn't flooded; a failure
 * then costs a fee and shows on the next read instead of here.
 */
async function tx(what: string, ixs: Instruction[], payer: Key, extra: CryptoKeyPair[] = [], fast = false): Promise<boolean> {
  if (!ixs.length) return true
  try {
    await send(rpc, ixs, payer, { extra, computeUnits: 600_000, skipSimulation: fast, noWait: fast })
    return true
  } catch (e) {
    const m = (e as Error).message
    // Expected while waiting: a window just started or ended and the next publish hasn't landed yet.
    if (!/No Live sample|Too early|already recorded/i.test(m)) log(`  ${what}: ${m}`)
    return false
  }
}

const now = () => Math.floor(Date.now() / 1000)

async function main() {
  const [admin, oracle, keeper, house] = await Promise.all([adminKey(), roleKey('oracle'), roleKey('keeper'), roleKey('house')])
  const c: Ctx = {
    admin, oracle, keeper, house,
    houseTrader: await PDAS.trader(house.address, PORTFOLIO.house, 0),
    backstop: await PDAS.trader(house.address, PORTFOLIO.backstop, 0),
    keeperUsdc: await ata(keeper.address),
  }
  if (!(await rpc.account(await PDAS.perpsConfig()))) throw new Error('Not initialised: run pnpm chain:setup first')
  if (!(await rpc.account(c.keeperUsdc))) await tx('keeper token account', [await createAtaIx(keeper.address, keeper.address)], keeper)
  log(`oracle ${oracle.address} keeper ${keeper.address} house ${house.address}`)

  const { LiveHub } = await import('../lib/server/live')
  const hub = new LiveHub({ goals: true })
  hub.watchSlate()
  const watched = new Map<string, Watched>()
  // The fast path: a goal or a price jump is acted on the moment a source shows it, not on the next pass.
  hub.goals!.onScore((sc) => { const w = watched.get(sc.gameId); if (w) void onGoal(c, w, sc).catch((e) => log(`goal ${sc.gameId}: ${(e as Error).message}`)) })
  hub.goals!.onJump((j) => { const w = watched.get(j.gameId); if (w) void onJump(c, w, j).catch((e) => log(`jump ${j.gameId}: ${(e as Error).message}`)) })
  serveStatus(hub)

  let lastPick = 0, lastKeeper = 0, lastFunding = 0, lastSol = 0
  for (;;) {
    const t0 = Date.now()
    if (t0 - lastSol > 120_000) { lastSol = t0; await topUp(c) }
    if (t0 - lastPick > 15_000) { lastPick = t0; pick(hub, watched) }
    for (const w of watched.values()) {
      try { await tickGame(c, hub, w) } catch (e) { log(`${w.id}: ${(e as Error).message}`) }
    }
    if (t0 - lastKeeper > 10_000) {
      lastKeeper = t0
      const funding = t0 - lastFunding > 60_000
      if (funding) lastFunding = t0
      try { await keeperPass(c, watched, funding) } catch (e) { log(`keeper: ${(e as Error).message}`) }
    }
    await sleep(Math.max(1_000, TICK_MS - (Date.now() - t0)))
  }
}

/** Which games to run: BOT_GAMES, else live ones and those about to start, soonest first. */
function pick(hub: InstanceType<typeof import('../lib/server/live').LiveHub>, watched: Map<string, Watched>) {
  const slate = hub.records(null, null)
  const games = Object.values(slate.games)
  const soon = (g: Game) => g.status === 'live' || (g.status === 'scheduled' && Date.parse(g.startsAt) - Date.now() < LEAD_MIN * 60_000)
  if (!games.length) return
  const want = ONLY ? games.filter((g) => ONLY.includes(g.id)) : games.filter(soon).sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(0, MAX_GAMES)
  for (const g of want) {
    if (watched.has(g.id)) continue
    // A game still being watched (settling) counts toward the cap: each one costs the keeper rent.
    if (!ONLY && watched.size >= MAX_GAMES) break
    log(`watching ${g.id} (${g.status})`)
    watched.set(g.id, { id: g.id, stop: hub.watchGame(g.id), plays: new Map(), lastPublish: new Map(), lastSpline: new Map(), lastQuote: new Map(), settled: false, finalAt: null, cg: null, since: now(), holdUntil: 0, lastGoalAt: 0 })
  }
  for (const w of watched.values()) {
    // Keep a finished game until its markets are settled, then let it go.
    if (!want.some((g) => g.id === w.id) && (w.settled || (w.finalAt && now() - w.finalAt > 6 * 3600))) { w.stop(); watched.delete(w.id); log(`stopped ${w.id}`) }
  }
}

function gameFeeds(hub: InstanceType<typeof import('../lib/server/live').LiveHub>, id: string, t: number): { g: Game; fs: FeedSet } | null {
  const r = hub.records(id, null)
  const g = r.games[id]
  if (!g) return null
  const of = <T extends { gameId: string | null }>(x: Record<string, T>) => Object.values(x).filter((y) => y.gameId === id)
  return { g, fs: feeds(g, of(r.markets), joinSeries(of(r.series)), of(r.events), VENUES, t, false) }
}

async function tickGame(c: Ctx, hub: InstanceType<typeof import('../lib/server/live').LiveHub>, w: Watched) {
  const t = now()
  const x = gameFeeds(hub, w.id, t)
  if (!x) return
  const { g, fs } = x
  const results: Result[] = [...resultsOf(g), 'share']
  let cg = await readGame(rpc, w.id, results, c.house.address, t)

  // Keeper: Feeds, Perps markets and the house's splines, once.
  if (await ensureMarkets(c, w, cg)) cg = await readGame(rpc, w.id, results, c.house.address, t)

  // Oracle.
  const oracleIxs: Instruction[] = []
  for (const side of cg.sides) {
    const f = feedOf(fs, side.addrs.result)
    if (f && side.feed) oracleIxs.push(...(await oracleFor(c, w, side, f, fs, t)))
  }
  await tx(`oracle ${w.id}`, oracleIxs, c.oracle, [], true)
  if (g.status === 'final' && w.finalAt === null) w.finalAt = t

  // House: Perps splines.
  const splineIxs: Instruction[] = []
  for (const side of cg.sides) {
    const f = feedOf(fs, side.addrs.result)
    if (f) splineIxs.push(...(await houseSpline(c, w, side, f, fs, t)))
  }
  await tx(`house spline ${w.id}`, splineIxs, c.house, [], true)

  // Swing: windows, prices to beat, results, the house's quotes and collecting.
  // New windows only where SWING_RESULTS says; any already open are still seen through.
  for (const side of cg.sides) {
    const f = feedOf(fs, side.addrs.result)
    if (!f) continue
    await swingFor(c, w, g, cg, side, f, t, SWING_RESULTS.has(side.addrs.result))
  }

  w.cg = cg
  status.games = { ...(status.games as object), [w.id]: {
    status: g.status, at: new Date().toISOString(),
    feeds: cg.sides.map((s) => ({ result: s.addrs.result, feed: s.addrs.feed, onChain: s.feed ? FEED_STATUS[s.feed.status] : 'missing', price: s.feed ? s.feed.price_ppm / 1e6 : null, sim: feedOf(fs, s.addrs.result)?.status, market: s.addrs.result === 'share' ? null : s.addrs.market })),
    windows: cg.windows.filter((y) => y.market).map((y) => ({ result: y.result, start: y.addrs.start, status: y.market!.status })),
  } }
}

async function ensureMarkets(c: Ctx, w: Watched, cg: ChainGame): Promise<boolean> {
  let changed = false
  const { gameHash } = await import('../lib/chain/programs')
  for (const side of cg.sides) {
    const r = side.addrs.result
    if (!side.feed) {
      changed = await tx(`create feed ${w.id} ${r}`, [await ix('feed', 'create_feed', { admin: c.admin.address, feed: side.addrs.feed }, { game_hash: await gameHash(w.id), outcome: side.addrs.outcome, game_id: w.id })], c.admin) || changed
      log(`feed ${w.id} ${r} ${side.addrs.feed}`)
      continue
    }
    // The share is Swing's: a Feed and no Perps market.
    if (r === 'share') continue
    if (!side.market) {
      const book = await freshKey()
      const rent = await rpc.rent(UNITS.perpsBookLen)
      const ok = await tx(`add market ${w.id} ${r}`, [
        createAccountIx(c.admin.address, book.address, rent, UNITS.perpsBookLen, PROGRAMS.perps),
        await ix('perps', 'add_market', { admin: c.admin.address, feed: side.addrs.feed, book: book.address }, { params: null }),
      ], c.admin, [book.keys])
      if (ok) log(`perps market ${w.id} ${r} ${side.addrs.market} (book ${book.address})`)
      changed = ok || changed
      continue
    }
    const has = side.splines?.splines.some((s) => s.active === 1 && s.owner === c.houseTrader)
    if (!has) {
      const index = side.feed.price_ppm ? side.feed.price_ppm / 1e6 : 0.5
      const cap = BigInt(capFor(index) * UNITS.lotsPerContract)
      const ok = await tx(`register spline ${w.id} ${r}`, [await ix('perps', 'register_spline', {
        authority: c.house.address, market: side.addrs.market, book: side.market.book, splines: side.market.splines, trader: c.houseTrader,
      }, { max_long_lots: cap, max_short_lots: cap, leverage_decrease_bps: 0 })], c.house)
      if (ok) log(`house spline on ${w.id} ${r}, cap ${capFor(index).toLocaleString()} contracts`)
      changed = ok || changed
    }
  }
  return changed
}

/** Plays, then a publish or a halt, then the final result. */
async function oracleFor(c: Ctx, w: Watched, side: PerpsSide, f: Feed, fs: FeedSet, t: number): Promise<Instruction[]> {
  const cf = side.feed!
  if (cf.status === 2) return []
  const out: Instruction[] = []
  const acc = { oracle: c.oracle.address, feed: side.addrs.feed }
  let publishTs = Number(cf.publish_ts)

  // Plays: one a tick, in order, each one valid against the Feed's score.
  const sent = w.plays.get(f.result) ?? cf.play_seq
  const p = fs.plays[sent]
  if (p) {
    const periods = fs.plays.slice(0, sent + 1).filter((y) => y.kind === 'period').length
    const kind = p.kind === 'home' ? 1 : p.kind === 'away' ? 2 : 3
    const [h, a] = p.score
    const valid = p.kind === 'home' ? h > cf.score_home && a === cf.score_away : p.kind === 'away' ? a > cf.score_away && h === cf.score_home : h === cf.score_home && a === cf.score_away
    if (valid) {
      const ts = Math.max(publishTs, Math.min(Math.floor(p.t), t))
      out.push(await ix('feed', 'play', acc, { kind, score_home: h, score_away: a, period: Math.max(cf.period, 1 + periods - (p.kind === 'period' ? 1 : 0)), ts: BigInt(ts) }))
      publishTs = ts
      log(`play ${w.id} ${f.result}: ${p.label}`)
    } else log(`skipped play ${w.id} ${f.result}: ${p.label} (score ${h}-${a} vs ${cf.score_home}-${cf.score_away})`)
    w.plays.set(f.result, sent + 1)
    return out
  }

  if (f.final !== null) {
    out.push(await ix('feed', 'finalize', acc, { final_ppm: f.final * UNITS.ppm }))
    log(`final ${w.id} ${f.result}: ${f.final}`)
    return out
  }

  const venues = new Set(f.venues.map((v) => v.venue))
  const bits = [...venues].reduce((s, v) => s | (BITS[v] ?? 0), 0)
  const enough = venues.size >= 2
  if (f.status === 'live' && enough && f.price !== null && t > publishTs && t >= w.holdUntil) {
    const last = w.lastPublish.get(f.result)
    const moved = !last || Math.abs(last.price - f.price) >= 0.0005
    if (moved || t - (last?.t ?? 0) >= 10 || cf.status !== 0) {
      out.push(await ix('feed', 'publish', acc, {
        price: Math.round(f.price * UNITS.ppm), twap: Math.round((f.twap ?? f.price) * UNITS.ppm), spread: Math.round((f.spread ?? 0) * UNITS.ppm), venues: bits, ts: BigInt(t),
      }))
      w.lastPublish.set(f.result, { t, price: f.price })
    }
  } else if (cf.status === 0 && (f.status === 'halted' || !enough) && t >= publishTs && t - w.since > WARMUP_S) {
    out.push(await ix('feed', 'halt', acc, { ts: BigInt(t) }))
    log(`halt ${w.id} ${f.result}: ${f.reason ?? 'fewer than two venues'}`)
  }
  return out
}

/** The house's spline (docs/contracts.md §8.3), requoted when the mid moves or before it expires. */
async function houseSpline(c: Ctx, w: Watched, side: PerpsSide, f: Feed, fs: FeedSet, t: number): Promise<Instruction[]> {
  if (!side.market || !side.feed || side.feed.status !== 0 || f.price === null) return []
  if (!side.splines?.splines.some((s) => s.active === 1 && s.owner === c.houseTrader)) return []
  const held = Number(side.owners.get(c.houseTrader) ?? 0n) / UNITS.lotsPerContract
  const sp = perpsSpline(f.price, held, f.line.length ? valueAt(f.line, fs.now - 10) : null)
  const mid = Math.min(999, Math.max(1, Math.round(sp.mid * 1000)))
  const last = w.lastSpline.get(f.result)
  if (last && last.mid === mid && t - last.t < 15) return []
  w.lastSpline.set(f.result, { t, mid })
  const regions = (rs: typeof sp.bids) => rs.filter((r) => r.density > 0).map((r) => ({ start: r.start, end: r.end, density: BigInt(Math.floor(r.density * UNITS.lotsPerContract)), hidden_take: 0n, lifespan_slots: LIFESPAN }))
  return [await ix('perps', 'update_spline', {
    authority: c.house.address, market: side.addrs.market, book: side.market.book, splines: side.market.splines, trader: c.houseTrader,
  }, { mid_ticks: mid, bids: regions(sp.bids), asks: regions(sp.asks) })]
}

async function swingFor(c: Ctx, w: Watched, g: Game, cg: ChainGame, side: PerpsSide, f: Feed, t: number, open: boolean) {
  const r = side.addrs.result
  const mine = cg.windows.filter((y) => y.result === r)
  const cur = windowStart(t)
  const live = side.feed?.status === 0

  // The next window, made before it starts (the program wants start_ts in the future).
  const nextW = mine.find((y) => y.addrs.start === cur + WINDOW_S)
  const soon = g.status === 'live' || (g.status === 'scheduled' && Date.parse(g.startsAt) / 1000 - t < SWING_LEAD_MIN * 60)
  if (open && nextW && !nextW.market && live && soon && cur + WINDOW_S - t > 5) {
    const book = await freshKey()
    const rent = await rpc.rent(UNITS.swingBookLen)
    const { GUSDC_MINT } = await import('../lib/chain/programs')
    const ok = await tx(`swing window ${w.id} ${r}`, [
      createAccountIx(c.keeper.address, book.address, rent, UNITS.swingBookLen, PROGRAMS.swing),
      await ix('swing', 'create_market', { keeper: c.keeper.address, feed: side.addrs.feed, book: book.address, mint: GUSDC_MINT }, { start_ts: BigInt(cur + WINDOW_S) }),
      await ix('swing', 'create_market_vaults', { keeper: c.keeper.address, market: nextW.addrs.market, up_mint: nextW.addrs.up, down_mint: nextW.addrs.down, mint: GUSDC_MINT }),
    ], c.keeper, [book.keys])
    if (ok) log(`swing window ${w.id} ${r} ${new Date((cur + WINDOW_S) * 1000).toISOString().slice(11, 16)}`)
  }

  for (const win of mine) {
    const m = win.market
    if (!m) continue
    const start = Number(m.start_ts), end = Number(m.end_ts)
    const acc = { market: win.addrs.market, feed: side.addrs.feed }
    if (m.status === 0 && m.beat_ts === 0n && t >= start && due(`beat:${win.addrs.market}`, 10)) await tx(`record beat ${r}`, [await ix('swing', 'record_beat', acc)], c.keeper)
    if (m.status === 0 && t >= end + 2 && due(`resolve:${win.addrs.market}`, 10)) {
      const ok = await tx(`resolve ${r}`, [await ix('swing', 'resolve', acc)], c.keeper)
      if (!ok && t > end + 3600) await tx(`resolve invalid ${r}`, [await ix('swing', 'resolve_invalid', acc)], c.keeper)
    }
  }

  // The house's quotes on the window that is trading now.
  const now_ = mine.find((y) => y.addrs.start === cur)
  if (now_?.market && now_.market.status === 0) await houseSwing(c, w, now_, f, t)

  // Past windows: take the house's orders down, collect fills and redeem once resolved.
  // The house trades from its wallet, so its fills are claimed to the wallet (claim) and redeemed there.
  for (const win of mine) {
    if (!win.market || Number(win.market.end_ts) > t) continue
    const resting = [...(win.book?.bids ?? []), ...(win.book?.asks ?? [])].some((o) => o.owner === c.house.address)
    const credit = win.credit.usdc + win.held.up + win.held.down > 0
    const ixs: Instruction[] = []
    if (resting) ixs.push(await swingCancelAllIx(win, c.house.address))
    if (credit) ixs.push(...(await swingAtaIxs(win, c.house.address)), await swingClaimIx(win, c.house.address))
    if (win.market.status !== 0 && win.up + win.down > 0) ixs.push(await swingRedeemIx(win, c.house.address, win.up, win.down))
    if (ixs.length && due(`collect:${win.addrs.market}`, 30)) await tx(`house collect ${r}`, ixs, c.house)
    if (win.market.status !== 0) await payOut(c, win, r)
  }
}

const paidOut = new Set<string>()

/**
 * Automatic payouts: once a window is decided, pay every trader's shares and credits into
 * their trading account (`settle`, open to anyone). Four to a transaction; the house is
 * left to its own claim above.
 */
async function payOut(c: Ctx, win: SwingWindow, r: string) {
  const market = win.addrs.market
  if (paidOut.has(market) || !win.market || !due(`payout:${market}`, 15)) return
  const owed = (await swingHolders(rpc, market)).filter((b) => b.owner !== c.house.address)
  const traders = owed.length ? await rpc.accounts(await Promise.all(owed.map((b) => PDAS.trader(b.owner, 0, 0)))) : []
  // A balance with no trading account behind it (an older wallet-paid maker) is collected from the page instead.
  const payable = owed.filter((_, i) => traders[i])
  if (!payable.length) { paidOut.add(market); return }
  for (let i = 0; i < payable.length; i += 4) {
    const ixs = await Promise.all(payable.slice(i, i + 4).map((b) => swingSettleIx(market, win.market!, b.owner, c.keeper.address)))
    if (await tx(`pay out ${r} (${ixs.length})`, ixs, c.keeper)) log(`paid out ${ixs.length} on ${r} ${market.slice(0, 6)}`)
  }
}

async function houseSwing(c: Ctx, w: Watched, win: SwingWindow, f: Feed, t: number) {
  const m = win.market!
  const end = Number(m.end_ts)
  const beat = m.beat_ts !== 0n ? m.beat_ppm / UNITS.ppm : null
  const houseNet = win.down + win.credit.down - (win.up + win.credit.up)
  const q = swingQuote(f.twap, beat, sigmaOf(f.line, 900), end - t, WINDOW_S, houseNet)
  const mineOrders = [...(win.book?.bids ?? []), ...(win.book?.asks ?? [])].filter((o) => o.owner === c.house.address)
  const bidC = Math.round(q.bid * 100), askC = Math.round(q.ask * 100)
  const key = `${win.addrs.market}:${bidC}:${askC}`
  const quoting = q.quoting && f.status === 'live'
  if (!quoting) {
    if (mineOrders.length) await tx('house swing pause', [await swingCancelAllIx(win, c.house.address)], c.house)
    w.lastQuote.delete(win.addrs.market)
    return
  }
  // Requote when the prices move or an order was taken.
  const full = mineOrders.length === 2 && mineOrders.every((o) => Number(o.lots) >= q.size * 0.5)
  if (w.lastQuote.get(win.addrs.market) === key && full) return
  const ixs: Instruction[] = [...(await swingAtaIxs(win, c.house.address))]
  if (mineOrders.length) ixs.push(await swingCancelAllIx(win, c.house.address))
  // Bid Up at the bid, and offer Up at the ask by bidding for Down at 100 - ask.
  ixs.push(await swingOrderIx(win, c.house.address, { action: 'buy', outcome: 'up', cents: bidC, shares: q.size, kind: 'Limit' }))
  ixs.push(await swingOrderIx(win, c.house.address, { action: 'buy', outcome: 'down', cents: 100 - askC, shares: q.size, kind: 'Limit' }))
  if (await tx('house swing quote', ixs, c.house, [], true)) w.lastQuote.set(win.addrs.market, key)
}

/** Funding, triggers, liquidations and settlement for every market the bot runs. */
async function keeperPass(c: Ctx, watched: Map<string, Watched>, funding: boolean) {
  const sides: PerpsSide[] = []
  for (const w of watched.values()) {
    const cg = w.cg
    if (!cg) continue
    sides.push(...cg.sides.filter((s) => s.market))
    // Settled once every Perps market of the game is (the share has none).
    w.settled = cg.sides.filter((s) => s.addrs.result !== 'share').every((s) => s.market?.status === 2)
  }
  if (!sides.length) return
  const byMarket = new Map(sides.map((s) => [s.addrs.market as string, s]))
  const traders = await allTraders(rpc)
  const events = new Map<string, { trader: Address; c: ConditionalAcct }[]>()
  const { backstop, keeper } = c
  const vault = await PDAS.perpsVault()

  for (const s of sides) {
    const m = s.market!
    const base = { market: s.addrs.market, feed: s.addrs.feed, book: m.book }
    if (funding && m.status === 0 && s.feed?.status !== 2) await tx('crank funding', [await ix('perps', 'crank_funding', base)], keeper)
    if (s.feed?.status === 2 && m.status === 0) await tx('settle market', [await ix('perps', 'settle_market', { ...base, splines: m.splines })], keeper)
  }

  for (const { address: trader, acct } of traders) {
    for (const p of acct.positions) {
      const s = byMarket.get(p.market)
      if (!s || p.lots === 0n) continue
      const m = s.market!
      // Settlement.
      if (m.status !== 0) { await tx('settle position', [await ix('perps', 'settle_position', { market: s.addrs.market, trader, backstop })], keeper); continue }
      if (acct.has_spline || acct.covered || s.feed?.status !== 0) continue
      // Liquidation, worked out with the program's margin rule and checked by simulation.
      const mark = (m.mark_ppm || s.feed.price_ppm) / UNITS.ppm
      const lots = Number(p.lots), contracts = Math.abs(lots) / UNITS.lotsPerContract
      const upnl = (lots > 0 ? lots * mark * UNITS.ppm / 100 - Number(p.quote) : Number(p.quote) - Math.abs(lots) * mark * UNITS.ppm / 100) / UNITS.share
      const initial = (contracts * mark) / maxLeverage(contracts)
      const equity = Number(acct.collateral) / UNITS.share + upnl
      if (equity < initial * 0.5) {
        log(`liquidating ${trader} on ${s.addrs.result}: equity ${equity.toFixed(2)}, maintenance ${(initial * 0.5).toFixed(2)}`)
        await tx('liquidate', [await ix('perps', 'liquidate', {
          caller: keeper.address, market: s.addrs.market, feed: s.addrs.feed, book: m.book, splines: m.splines, trader, backstop, vault, caller_usdc: c.keeperUsdc,
        }, { lots: BigInt(Math.abs(lots)) }, makerAccounts(s, trader))], keeper)
      }
    }
    // Triggers: try each one the Feed may have set off; the program decides, and a refused simulation costs nothing.
    // Event triggers fire while the goal guard holds (the fast path usually beats this pass to it).
    for (const cond of acct.conditionals) {
      if (!cond.active) continue
      const s = byMarket.get(cond.market)
      if (!s?.feed || !s.market || s.feed.status === 2) continue
      if (cond.trigger > 2) {
        const list = events.get(cond.market) ?? []
        list.push({ trader, c: cond })
        events.set(cond.market, list)
      }
      if (cond.trigger <= 2 && s.feed.status !== 0) continue
      const price = s.feed.price_ppm
      const held = acct.positions.find((p) => p.market === cond.market)?.lots ?? 0n
      const fire = cond.trigger === 1 ? (held > 0n ? price >= cond.trigger_price_ppm : held < 0n && price <= cond.trigger_price_ppm)
        : cond.trigger === 2 ? (held > 0n ? price <= cond.trigger_price_ppm : held < 0n && price >= cond.trigger_price_ppm)
          : eventFires(cond, s.feed) !== 'no'
      if (!fire) continue
      const ok = await tx(`trigger ${cond.id}`, [await ix('perps', 'trigger_conditional', {
        caller: keeper.address, market: s.addrs.market, feed: s.addrs.feed, book: s.market.book, splines: s.market.splines, trader,
      }, { id: cond.id }, makerAccounts(s, trader))], keeper)
      if (ok) log(`fired trigger ${cond.id} for ${trader}`)
    }
  }
  pendingEvents = events
}

// ── The goal path ─────────────────────────────────────────────────────────────

/** Event triggers waiting on each Perps market, from the last keeper pass. */
let pendingEvents = new Map<string, { trader: Address; c: ConditionalAcct }[]>()
/** Triggers put in the same transaction as the play; the rest go straight after it. */
const IN_BUNDLE = 3

type FeedNow = Pick<FeedAcct, 'play_seq' | 'score_home' | 'score_away' | 'period' | 'last_play'>

/** The Perps program's event_fires, on a Feed as it is (or will be just after a play). */
function eventFires(cond: ConditionalAcct, f: FeedNow): 'yes' | 'no' | 'cancel' {
  if (cond.trigger <= 2 || f.play_seq <= cond.play_seq_at) return 'no'
  const home = f.score_home > cond.score_home_at, away = f.score_away > cond.score_away_at
  switch (cond.trigger) {
    case 3: return home ? 'yes' : 'no'
    case 4: return away ? 'yes' : 'no'
    case 5: return !home && !away ? 'no' : home && away ? 'cancel' : away === (cond.param_a === 1) ? 'yes' : 'cancel'
    case 6: return f.period > cond.param_a || (f.period === cond.param_a && f.last_play === 3) ? 'yes' : 'no'
    case 7: return f.score_home === cond.param_a && f.score_away === cond.param_b ? 'yes' : 'no'
    default: return 'no'
  }
}

const triggerIx = (c: Ctx, s: PerpsSide, trader: Address, id: number) => ix('perps', 'trigger_conditional', {
  caller: c.keeper.address, market: s.addrs.market, feed: s.addrs.feed, book: s.market!.book, splines: s.market!.splines, trader,
}, { id }, makerAccounts(s, trader))

/** Signed once, sent to every RPC endpoint at once, no simulation. */
const blast = (ixs: Instruction[], payer: Key, extra: Key[] = []) =>
  send(rpc, ixs, payer, { extra: extra.map((k) => k.keys), computeUnits: 1_400_000, skipSimulation: true, noWait: true, broadcast: true })

/** Wait until the cluster has the transaction (processed is enough), or it failed, or `ms` passed. */
async function landed(sig: string, ms = 10_000): Promise<{ ok: boolean; at: number; err?: string }> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    await sleep(150)
    const s = await rpc.seen(sig).catch(() => null)
    if (s) return s.err ? { ok: false, at: Date.now(), err: JSON.stringify(s.err) } : { ok: true, at: Date.now() }
  }
  return { ok: false, at: Date.now(), err: 'not seen' }
}

interface GoalRec {
  game: string; score: string; scorer: 'home' | 'away'; source: string; seenAt: string
  /** ms from first seen to the play being sent, and to it landing on chain. */
  sentMs: number | null; onChainMs: number | null
  triggers: number; fired: number; firedMs: number | null; note?: string
}
const goalLog: GoalRec[] = []

/**
 * A goal, the moment any source shows it: for each of the game's Feeds one transaction
 * with the play and the event triggers it sets off on that market, so they fill against
 * the book as it stood before the goal. If that transaction fails (a trigger without the
 * margin, say), the play goes alone and each trigger after it.
 */
async function onGoal(c: Ctx, w: Watched, sc: ScoreSeen) {
  const rec: GoalRec = {
    game: w.id, score: `${sc.home}-${sc.away}`, scorer: sc.side, source: SOURCE_LABEL[sc.source], seenAt: new Date(sc.seenAt).toISOString(),
    sentMs: null, onChainMs: null, triggers: 0, fired: 0, firedMs: null,
  }
  goalLog.unshift(rec)
  goalLog.length = Math.min(goalLog.length, 50)
  status.goals = goalLog.slice(0, 10)
  const cg = w.cg
  if (!cg) { rec.note = 'game not read yet; the next pass sends it'; return }
  const t = now()
  const kind = sc.side === 'home' ? 1 : 2
  w.lastGoalAt = Date.now()
  await Promise.all(cg.sides.map(async (side) => {
    const cf = side.feed
    if (!cf || cf.status === 2) return
    const valid = sc.side === 'home' ? sc.home > cf.score_home && sc.away === cf.score_away : sc.away > cf.score_away && sc.home === cf.score_home
    if (!valid) { rec.note = `on chain already ${cf.score_home}-${cf.score_away}`; return }
    const period = Math.max(cf.period, 1)
    const play = await ix('feed', 'play', { oracle: c.oracle.address, feed: side.addrs.feed }, { kind, score_home: sc.home, score_away: sc.away, period, ts: BigInt(Math.max(Number(cf.publish_ts), t)) })
    const after: FeedNow = { play_seq: cf.play_seq + 1, score_home: sc.home, score_away: sc.away, period, last_play: kind }
    const due = side.market && side.addrs.result !== 'share' ? (pendingEvents.get(side.addrs.market) ?? []).filter((p) => eventFires(p.c, after) !== 'no') : []
    const fires = due.filter((p) => eventFires(p.c, after) === 'yes').length
    rec.triggers += fires
    const first = due.slice(0, IN_BUNDLE)
    const trig = await Promise.all(first.map((p) => triggerIx(c, side, p.trader, p.c.id)))
    const sig = await blast([play, ...trig], c.oracle, trig.length ? [c.keeper] : [])
    rec.sentMs ??= Date.now() - sc.seenAt
    let r = await landed(sig)
    let rest = due.slice(IN_BUNDLE)
    if (!r.ok && trig.length) {
      log(`  goal bundle on ${side.addrs.result} refused (${r.err}); the play alone, then each trigger`)
      r = await landed(await blast([play], c.oracle))
      rest = due
    }
    if (!r.ok) { rec.note = `play on ${side.addrs.result}: ${r.err}`; return }
    // As a floor, not +1: the regular pass may have sent the same play and counted it already.
    w.plays.set(side.addrs.result, Math.max(w.plays.get(side.addrs.result) ?? 0, cf.play_seq + 1))
    rec.onChainMs = Math.min(rec.onChainMs ?? Infinity, r.at - sc.seenAt)
    if (rest === due) {
      // Nothing fired with the play: each on its own, all at once.
      const outs = await Promise.all(rest.map(async (p) => landed(await blast([await triggerIx(c, side, p.trader, p.c.id)], c.keeper))))
      rec.fired += outs.filter((o, i) => o.ok && eventFires(rest[i]!.c, after) === 'yes').length
      const last = outs.filter((o) => o.ok).map((o) => o.at)
      if (last.length) rec.firedMs = Math.max(rec.firedMs ?? 0, Math.max(...last) - sc.seenAt)
    } else {
      rec.fired += first.filter((p) => eventFires(p.c, after) === 'yes').length
      if (first.length) rec.firedMs = Math.max(rec.firedMs ?? 0, r.at - sc.seenAt)
      const outs = await Promise.all(rest.map(async (p) => landed(await blast([await triggerIx(c, side, p.trader, p.c.id)], c.keeper))))
      rec.fired += outs.filter((o, i) => o.ok && eventFires(rest[i]!.c, after) === 'yes').length
      const last = outs.filter((o) => o.ok).map((o) => o.at)
      if (last.length) rec.firedMs = Math.max(rec.firedMs ?? 0, Math.max(...last) - sc.seenAt)
    }
  }))
  status.goals = goalLog.slice(0, 10)
  const s = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(2)} s`)
  log(`GOAL ${w.id} ${rec.score} (${sc.side}) first seen by ${rec.source}: sent in ${s(rec.sentMs)}, on chain in ${s(rec.onChainMs)}, ${rec.fired}/${rec.triggers} triggers filled in ${s(rec.firedMs)}${rec.note ? ` (${rec.note})` : ''}`)
}

/**
 * A venue's winner price jumped: something happened that the scoreboards haven't shown yet.
 * Halt the game's Feeds at once (no new positions against the house's old quotes) and hold
 * publishing for 20 s, by when the goal, if it was one, has arrived from a scoreboard.
 */
async function onJump(c: Ctx, w: Watched, j: Jump) {
  const t = now()
  // The move after a goal already handled is expected.
  if (Date.now() - w.lastGoalAt < 60_000) return
  const fresh = t >= w.holdUntil
  w.holdUntil = t + 20
  log(`price jump ${w.id}: ${j.venue} ${j.pick} ${Math.round(j.from * 100)}¢ to ${Math.round(j.to * 100)}¢${fresh ? ', halting the Feeds for 20 s' : ''}`)
  const cg = w.cg
  if (!fresh || !cg) return
  const ixs = await Promise.all(cg.sides.filter((s) => s.feed && s.feed.status === 0).map((s) =>
    ix('feed', 'halt', { oracle: c.oracle.address, feed: s.addrs.feed }, { ts: BigInt(Math.max(Number(s.feed!.publish_ts), t)) })))
  if (ixs.length) await blast(ixs, c.oracle)
}

/** Keep the keeper, oracle and house in SOL from the admin wallet; say so when the admin runs low. */
async function topUp(c: Ctx) {
  for (const [k, low, to] of [[c.keeper, SOL / 2n, 3n * SOL], [c.oracle, SOL / 5n, SOL], [c.house, SOL / 5n, SOL]] as const) {
    try {
      const have = await rpc.lamports(k.address)
      if (have >= low) continue
      const admin = await rpc.lamports(c.admin.address)
      if (admin < to + SOL / 2n) { log(`low on SOL: ${k.address} has ${Number(have) / 1e9}; the admin wallet ${c.admin.address} needs devnet SOL (solana airdrop or faucet.solana.com)`); continue }
      await send(rpc, [transferSolIx(c.admin.address, k.address, to - have)], c.admin)
      log(`topped up ${k.address} to ${Number(to) / 1e9} SOL`)
    } catch (e) { log(`top-up: ${(e as Error).message}`) }
  }
  status.sol = Object.fromEntries(await Promise.all([c.admin, c.oracle, c.keeper, c.house].map(async (k) => [k.address, Number(await rpc.lamports(k.address).catch(() => 0n)) / 1e9])))
}

/**
 * Status on 127.0.0.1 only. With BOT_DRILL=1, POST /drill?game=<id>&side=home|away plays a pretend goal through
 * the fast path, as if a scoreboard had just shown it, to time the path end to end. It moves
 * that game's score on chain for good (a Feed's score only goes up): use a game you don't need.
 */
function serveStatus(hub: InstanceType<typeof import('../lib/server/live').LiveHub>) {
  const port = Number(process.env.BOT_PORT ?? 3101)
  if (!port) return
  createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    const u = new URL(req.url ?? '/', 'http://x')
    // Off unless BOT_DRILL=1: a pretend goal moves a game's score on chain for good.
    if (req.method === 'POST' && u.pathname === '/drill' && process.env.BOT_DRILL === '1') {
      const game = u.searchParams.get('game') ?? '', side = u.searchParams.get('side') === 'away' ? 'away' : 'home'
      const sc = hub.drillGoal(game, side)
      res.statusCode = sc ? 200 : 404
      res.end(JSON.stringify(sc ?? { error: 'Not a game the bot is running' }))
      return
    }
    status.sources = Object.fromEntries(hub.goals?.last ?? [])
    res.end(JSON.stringify(status, null, 2))
  }).listen(port, '127.0.0.1', () => log(`status on http://127.0.0.1:${port}`))
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
