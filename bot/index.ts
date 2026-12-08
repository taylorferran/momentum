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
// Env: BOT_GAMES (comma-separated game ids, `demo` for the demo game, `live` for live games as with no list; default: live games and those starting
// within BOT_LEAD_MIN, at most BOT_MAX_GAMES), SWING_RESULTS (default share),
// SWING_LEAD_MIN (Swing windows from this long before kickoff, default 0: from kickoff
// until late in the game, lib/model/swingHours.ts),
// BOT_TICK_MS, BOT_LIFESPAN_SLOTS, BOT_PORT (0 for none, else PORT on a host), BOT_HOST,
// BOT_ALERT_URL, BOT_EXIT_AFTER_S, DEVNET_RPC_URL.

process.env.DATA_MODE = 'live'

import { createServer } from 'node:http'
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { Address, Instruction } from '@solana/kit'
import { adminKey, freshKey, roleKey, type Key } from './keys'
import { ata, createAccountIx, createAtaIx, ix, PDAS, PROGRAMS, transferSolIx, UNITS } from '../lib/chain/programs'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, Rpc, send, sleep } from '../lib/chain/send'
import { decode, FEED_STATUS, type ConditionalAcct, type FeedAcct } from '../lib/chain/accounts'
import { SOURCE_LABEL, type Jump, type ScoreSeen } from '../lib/server/goals'
import {
  allTraders, makerAccounts, readGame, swingAtaIxs, swingCancelAllIx, swingClaimIx, swingHolders, swingOrderIx, swingRedeemIx, swingSettleIx, treasuryOf, windowStart, WINDOW_S,
  type ChainGame, type PerpsSide, type SwingWindow,
} from '../lib/chain/game'
import { feeds, results as resultsOf, sigma as sigmaOf, type Feed, type FeedSet, type Result } from '../lib/sim/feed'
import { feedOf } from '../lib/sim/exchange'
import { perpsSpline, swingQuote, capFor, HOUSE } from '../lib/sim/house'
import { maxLeverage } from '../lib/sim/exchange'
import { joinSeries, valueAt } from '../lib/model/series'
import { swingPhase } from '../lib/model/swingHours'
import { clockDrift, driftOf } from '../lib/sim/drift'
import { triggerRates } from '../lib/sim/premium'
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
const SWING_LEAD_MIN = Number(process.env.SWING_LEAD_MIN ?? 0)
const SOL = 1_000_000_000n
/** After a demo game ends, how long before the next may be made: its result goes on chain first. */
const DEMO_SETTLE_MS = 8_000
/** How long after a window's start the Swing program takes its price to beat (RECORD_GRACE_S). */
const BEAT_GRACE_S = 90
const VENUES: Venue[] = ['world', 'polymarket', ...(process.env.SHOW_KALSHI === 'false' ? [] : ['kalshi' as const])]
/** The Feed program's venue ids (VENUE_* in contracts/programs/feed). */
const BITS: Record<string, number> = { world: 1, polymarket: 2, kalshi: 4 }
const PORTFOLIO = { house: 1, backstop: 9 }
/**
 * Quotes expire after this many slots unless requoted. The spec's 75 assumes a paid RPC;
 * on the public devnet endpoint a rate-limited pass can take longer, so the default is 250
 * (about 60 s: devnet makes a slot every 0.24 s or so, not 0.4). BOT_LIFESPAN_SLOTS sets it.
 */
const LIFESPAN = BigInt(process.env.BOT_LIFESPAN_SLOTS ?? Math.max(HOUSE.lifespanSlots, 250))
/**
 * When a Feed halts the house takes its quotes down at once, so nobody closes against a
 * price the venues have already left. The quotes from before a price jump are kept this
 * long: if the goal behind the jump reaches a scoreboard in that time, the goal's one
 * transaction puts them back up, plays the goal, fires the triggers that were armed
 * before the jump against them and takes them down again, all or nothing. A scoreboard
 * can show a goal a minute or more after the venues price it (ESPN was 70 s behind
 * Polymarket on 2026-12-06).
 */
const PRE_JUMP_S = 180
/** Requote the trigger rates when they move this much, or this often. */
const RATES_MOVE = 0.15
const RATES_EVERY_S = 120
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
  /** The house's last quote per Feed, kept so it can be put up again unchanged while the Feed is halted. */
  lastSpline: Map<Result, { t: number; mid: number; args: SplineArgs; pulled: boolean }>
  /** The house's quotes from just before the last price jump, for the goal's transaction (above). */
  preJump: Map<Result, { at: number; args: SplineArgs }>
  /** The trigger rates last put on chain, per market. */
  rates: Map<Result, { t: number; home: number; away: number }>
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
  /** The game as the hub last saw it. */
  game: Game | null
}

type SplineArgs = { mid_ticks: number; bids: Record<string, unknown>[]; asks: Record<string, unknown>[] }
/** No quotes: the spline stays registered with nothing on either side. */
const pulledArgs = (mid: number): SplineArgs => ({ mid_ticks: mid, bids: [], asks: [] })

interface Ctx { admin: Key; oracle: Key; keeper: Key; house: Key; houseTrader: Address; backstop: Address; keeperUsdc: Address }

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
const status: Record<string, unknown> = { started: new Date().toISOString(), games: {} }
/** For /health and the alert: when the last pass finished and the last price was published (ms). */
const health = { startedAt: Date.now(), tickAt: 0, publishAt: 0, ok: true }
/**
 * Healthy: a pass in the last minute, and while any game it runs is live, a publish in the last
 * 90 s (a Feed that stops moving is what traders notice). BOT_ALERT_URL (a Slack or Discord
 * webhook) hears when that changes.
 */
function healthy(): { ok: boolean; why: string } {
  const t = Date.now()
  if (t - health.startedAt < 120_000) return { ok: true, why: 'starting' }
  if (t - health.tickAt > 60_000) return { ok: false, why: `no pass for ${Math.round((t - health.tickAt) / 1000)} s` }
  const live = Object.values(status.games as Record<string, { status?: string }>).some((g) => g.status === 'live')
  if (live && t - health.publishAt > 90_000) return { ok: false, why: `a game is live and nothing published for ${Math.round((t - health.publishAt) / 1000)} s` }
  return { ok: true, why: live ? 'publishing' : 'no live game' }
}

/**
 * BOT_EXIT_AFTER_S (on a host only, e.g. 300 on Railway): a bot unhealthy that long exits, and the
 * host's restart policy starts a fresh one. A health check only gates a deploy; a process that is
 * up but stuck would otherwise stay stuck. Unset locally, where nothing would restart it.
 */
async function watchHealth() {
  const url = process.env.BOT_ALERT_URL
  const exitAfter = Number(process.env.BOT_EXIT_AFTER_S ?? 0) * 1000
  let since = 0
  const alert = (text: string) => url
    ? fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, content: text }) }).catch((e) => log(`alert: ${(e as Error).message}`))
    : Promise.resolve()
  for (;;) {
    await sleep(30_000)
    const h = healthy()
    if (!h.ok && exitAfter && since && Date.now() - since > exitAfter) {
      const text = `Momentum bot restarting: unhealthy for ${Math.round((Date.now() - since) / 1000)} s (${h.why})`
      log(text)
      await alert(text)
      process.exit(1)
    }
    if (h.ok === health.ok) continue
    health.ok = h.ok
    since = h.ok ? 0 : Date.now()
    const text = h.ok ? `Momentum bot recovered (${h.why})` : `Momentum bot unhealthy: ${h.why}`
    log(text)
    await alert(text)
  }
}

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
    if (!/No Live sample|Too early|already recorded|StillHeld|NotLiquidatable/i.test(m)) log(`  ${what}: ${m}`)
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
  // The demo market (lib/server/demo.ts): the bot owns it when BOT_GAMES names `demo`.
  const { DemoControl, demoDrift } = await import('../lib/server/demo')
  const demo = ONLY?.includes('demo') ? new DemoControl() : null
  demoRef = demo
  demoDriftFn = demoDrift
  if (demo && !demo.state) log(`demo game ${(await demo.create(demoTaken)).id} (press Start on /demo-market)`)
  const hub = new LiveHub({ goals: true, ...(demo ? { demo } : {}) })
  if (demo) {
    // 20 s after a demo game ends, the next is made, so one is always set up and trading.
    const { endOf } = await import('../lib/server/demo')
    let nextTry = 0
    setInterval(() => {
      const d = demo.state
      if (!d || d.startedAt === null || Date.now() < Math.max(nextTry, endOf(d) + 20_000)) return
      nextTry = Date.now() + 10 * 60_000
      void demoAction(demo, c, 'new', null).then((err) => { if (err) log(`demo new: ${err}`); else nextTry = 0 })
    }, 30_000)
  }
  hub.watchSlate()
  const watched = new Map<string, Watched>()
  // The fast path: a goal or a price jump is acted on the moment a source shows it, not on the next pass.
  hub.goals!.onScore((sc) => { const w = watched.get(sc.gameId); if (w) void onGoal(c, w, sc).catch((e) => log(`goal ${sc.gameId}: ${(e as Error).message}`)) })
  hub.goals!.onJump((j) => { const w = watched.get(j.gameId); if (w) void onJump(c, w, j).catch((e) => log(`jump ${j.gameId}: ${(e as Error).message}`)) })
  serveStatus(hub, watched, demo, c)
  setInterval(() => void scanPending(watched), PENDING_S * 1000)
  void watchHealth()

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
  // The demo game runs only when BOT_GAMES names it: each new game costs the admin rent.
  const soon = (g: Game) => !g.demo && (g.status === 'live' || (g.status === 'scheduled' && Date.parse(g.startsAt) - Date.now() < LEAD_MIN * 60_000))
  if (!games.length) return
  // Listed games always run; `live` in the list (or no list) adds live ones and those about to start, up to the cap.
  const listed = ONLY ? games.filter((g) => ONLY.includes(g.id) || (g.demo && ONLY.includes('demo'))) : []
  const auto = !ONLY || ONLY.includes('live') ? games.filter(soon).sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(0, MAX_GAMES) : []
  const want = [...listed, ...auto.filter((g) => !listed.includes(g))]
  for (const g of want) {
    if (watched.has(g.id)) continue
    // A game still being watched (settling) counts toward the cap: each one costs the keeper rent.
    const autoWatched = [...watched.keys()].filter((id) => !listed.some((l) => l.id === id)).length
    if (!listed.includes(g) && autoWatched >= MAX_GAMES) break
    log(`watching ${g.id} (${g.status})`)
    watched.set(g.id, { id: g.id, stop: hub.watchGame(g.id), plays: new Map(), lastPublish: new Map(), lastSpline: new Map(), preJump: new Map(), rates: new Map(), lastQuote: new Map(), settled: false, finalAt: null, cg: null, since: now(), holdUntil: 0, lastGoalAt: 0, game: null })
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
  w.game = g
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
    await swingFor(c, w, g, fs, cg, side, f, t, SWING_RESULTS.has(side.addrs.result))
  }

  w.cg = cg
  health.tickAt = Date.now()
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

  // Each fresh venue's own price and when it was read: the program checks freshness and takes the median itself.
  // Read times go on chain in whole seconds: one read this second floors to t, never past it.
  const readings = f.venues.filter((v) => BITS[v.venue] && v.readAt !== undefined && Math.floor(v.readAt) <= t)
    .map((v) => ({ venue: BITS[v.venue]!, price_ppm: Math.min(UNITS.ppm - 1, Math.max(1, Math.round(v.price * UNITS.ppm))), read_ts: BigInt(Math.floor(v.readAt!)) }))
  const enough = readings.some((r) => r.venue === BITS.polymarket) && readings.some((r) => r.venue === BITS.kalshi)
  if (f.status === 'live' && enough && f.price !== null && t > publishTs && t >= w.holdUntil) {
    const last = w.lastPublish.get(f.result)
    const moved = !last || Math.abs(last.price - f.price) >= 0.0005
    if (moved || t - (last?.t ?? 0) >= 10 || cf.status !== 0) {
      out.push(await ix('feed', 'publish', acc, { readings, twap: Math.round((f.twap ?? f.price) * UNITS.ppm), ts: BigInt(t) }))
      w.lastPublish.set(f.result, { t, price: f.price })
      health.publishAt = Date.now()
    }
  } else if (cf.status === 0 && (f.status === 'halted' || !enough) && t >= publishTs && t - w.since > WARMUP_S) {
    out.push(await ix('feed', 'halt', acc, { ts: BigInt(t) }))
    const missing = (['polymarket', 'kalshi'] as const).filter((v) => !readings.some((r) => r.venue === BITS[v]))
    log(`halt ${w.id} ${f.result}: ${f.reason ?? `no fresh ${missing.map((v) => v === 'kalshi' ? 'Kalshi' : 'Polymarket').join(' or ')} price`}`)
  }
  return out
}

/** The house's spline (docs/contracts.md §8.3), requoted when the mid moves or before it expires. */
async function houseSpline(c: Ctx, w: Watched, side: PerpsSide, f: Feed, fs: FeedSet, t: number): Promise<Instruction[]> {
  if (!side.market || !side.feed || side.feed.status === 2) return []
  if (!side.splines?.splines.some((s) => s.active === 1 && s.owner === c.houseTrader)) return []
  const accts = { authority: c.house.address, market: side.addrs.market, book: side.market.book, splines: side.market.splines, trader: c.houseTrader }
  const last = w.lastSpline.get(f.result)
  if (side.feed.status !== 0) {
    // Halted: take the quotes down (once), so no close or trigger fills at a price the venues have left.
    if (!last || last.pulled) return []
    w.lastSpline.set(f.result, { ...last, t, pulled: true })
    return [await ix('perps', 'update_spline', accts, pulledArgs(last.mid))]
  }
  if (f.price === null) return []
  const out: Instruction[] = []
  // What arming an event trigger costs here, requoted as the game moves.
  const rates = ratesFor(w, f.result, fs)
  const lastRates = w.rates.get(f.result)
  if (rates && (!lastRates || t - lastRates.t >= RATES_EVERY_S || Math.abs(rates.home - lastRates.home) > RATES_MOVE * lastRates.home || Math.abs(rates.away - lastRates.away) > RATES_MOVE * lastRates.away)) {
    out.push(await ix('perps', 'set_trigger_rates', accts, { home: rates.home, away: rates.away }))
    w.rates.set(f.result, { t, ...rates })
  }
  const held = Number(side.owners.get(c.houseTrader) ?? 0n) / UNITS.lotsPerContract
  const sp = perpsSpline(f.price, held, f.line.length ? valueAt(f.line, fs.now - 10) : null)
  const mid = Math.min(999, Math.max(1, Math.round(sp.mid * 1000)))
  if (last && !last.pulled && last.mid === mid && t - last.t < 15) return out
  const regions = (rs: typeof sp.bids) => rs.filter((r) => r.density > 0).map((r) => ({ start: r.start, end: r.end, density: BigInt(Math.floor(r.density * UNITS.lotsPerContract)), hidden_take: 0n, lifespan_slots: LIFESPAN }))
  const args = { mid_ticks: mid, bids: regions(sp.bids), asks: regions(sp.asks) }
  w.lastSpline.set(f.result, { t, mid, args, pulled: false })
  out.push(await ix('perps', 'update_spline', accts, args))
  return out
}

/** The house's trigger rates for one market, from the scenario model on the Feeds' prices (lib/sim/premium.ts). */
function ratesFor(w: Watched, r: Result, fs: FeedSet): { home: number; away: number } | null {
  const g = w.game
  if (!g || r === 'share') return null
  const p = (x: Result) => fs.feeds.find((y) => y.result === x)?.price ?? null
  const home = p('home'), away = p('away'), draw = p('draw')
  if (home === null || away === null || (g.league === 'epl' && draw === null)) return null
  const sum = home + away + (draw ?? 0)
  return triggerRates(g, { home: home / sum, away: away / sum, draw: (draw ?? 0) / sum }, r)
}

async function swingFor(c: Ctx, w: Watched, g: Game, fs: FeedSet, cg: ChainGame, side: PerpsSide, f: Feed, t: number, open: boolean) {
  const r = side.addrs.result
  const mine = cg.windows.filter((y) => y.result === r)
  const cur = windowStart(t)
  const live = side.feed?.status === 0

  // The next window, made before it starts (the program wants start_ts in the future).
  const nextW = mine.find((y) => y.addrs.start === cur + WINDOW_S)
  // From kickoff (SWING_LEAD_MIN earlier, for a demo) until late in the game, none at half-time.
  // The demo game keeps its windows open from the moment it is made, so one is already trading
  // when someone presses Start (a game kicked off mid-window would otherwise wait for the next).
  const demo = g.demo && demoRef?.state?.id === g.id ? demoRef.state : null
  const lead = demo ? Infinity : SWING_LEAD_MIN
  const hours = swingPhase(g, (cur + WINDOW_S) * 1000, lead) === 'open'
  if (open && nextW && !nextW.market && live && hours && cur + WINDOW_S - t > 5) {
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
    // No price to beat in time (the Feed had no Live price near the start, as when the game ended
    // just before the window began): the program lets anyone call it 50/50, both sides refunded.
    if (m.status === 0 && m.beat_ts === 0n && t > start + BEAT_GRACE_S && due(`void:${win.addrs.market}`, 10)) {
      if (await tx(`resolve invalid ${r}`, [await ix('swing', 'resolve_invalid', acc)], c.keeper)) log(`void ${w.id} ${r} ${new Date(start * 1000).toISOString().slice(11, 16)}: no price to beat, both sides refunded`)
      continue
    }
    if (m.status === 0 && m.beat_ts === 0n && t >= start && due(`beat:${win.addrs.market}`, 5)) {
      // The price to beat is the start plus the clock's drift: where the line goes in five minutes with no score.
      // The demo game runs its own clock and model, so it says its own drift.
      const x = demo ? demoDriftOf(demo, r, start) : driftOf(clockDrift(g, resultPrices(fs), WINDOW_S, t * 1000), r)
      const drift = Math.round(x * UNITS.ppm)
      if (await tx(`record beat ${r}`, [await ix('swing', 'record_beat', { ...acc, recorder: c.keeper.address }, { drift_ppm: drift })], c.keeper)) {
        log(`beat ${w.id} ${r} ${new Date(start * 1000).toISOString().slice(11, 16)}: clock drift ${(drift / 10_000).toFixed(2)}`)
      }
    }
    if (m.status === 0 && m.beat_ts !== 0n && t >= end + 2 && due(`resolve:${win.addrs.market}`, 10)) {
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
    // Twenty minutes after it ends, a decided window that everyone has been paid from is closed
    // and its rent (about 0.03 SOL: the book, vault and escrows) comes back to the keeper.
    if (win.market.status !== 0 && t > Number(win.market.end_ts) + CLOSE_AFTER_S && !resting && !credit && win.up + win.down === 0 && due(`close:${win.addrs.market}`, 300)) {
      const m = win.market
      const ok = await tx(`close window ${r}`, [await ix('swing', 'close_window', {
        keeper: c.keeper.address, market: win.addrs.market, book: m.book, up_mint: m.up_mint, down_mint: m.down_mint, vault: m.vault, up_escrow: m.up_escrow, down_escrow: m.down_escrow, treasury: await treasuryOf(rpc),
      })], c.keeper)
      if (ok) log(`closed window ${r} ${new Date(Number(m.start_ts) * 1000).toISOString().slice(11, 16)}, rent back to the keeper`)
    }
  }
}

/** The demo market's game, when this bot runs it (BOT_GAMES includes `demo`). */
let demoRef: import('../lib/server/demo').DemoControl | null = null
let demoDriftFn: typeof import('../lib/server/demo').demoDrift | null = null

/** The demo's drift on one result's line: the home line's, turned round for the away side. */
function demoDriftOf(d: import('../lib/server/demo').Demo, r: Result, startS: number): number {
  const x = demoDriftFn ? demoDriftFn(d, startS * 1000, WINDOW_S * 1000) : 0
  return r === 'away' ? -x : r === 'draw' ? 0 : x
}

/** Each result's Feed price now, for the clock's drift. */
function resultPrices(fs: FeedSet): { home?: number; away?: number; draw?: number } {
  const p = (r: Result) => fs.feeds.find((y) => y.result === r)?.price ?? undefined
  return { home: p('home'), away: p('away'), draw: p('draw') }
}

/** How long after a window ends the keeper closes it (it reads six past windows, 30 minutes). */
const CLOSE_AFTER_S = 20 * 60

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
  const q = swingQuote(f.twap, beat, sigmaOf(f.line, 900), end - t, WINDOW_S, houseNet, m.drift_ppm / UNITS.ppm)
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
  // Post-only: the house only makes, so its quotes need no relay signature (takers do).
  ixs.push(await swingOrderIx(win, c.house.address, { action: 'buy', outcome: 'up', cents: bidC, shares: q.size, kind: 'PostOnly' }))
  ixs.push(await swingOrderIx(win, c.house.address, { action: 'buy', outcome: 'down', cents: 100 - askC, shares: q.size, kind: 'PostOnly' }))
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
      // The risk ladder (docs/contracts.md §7), each rung checked by the program and tried by
      // simulation, so a refused one costs nothing: below initial margin its orders that add
      // risk are cancelled; below maintenance it is liquidated through the book; if the book
      // can't take it the backstop does; and an account under water once the backstop is
      // spent is closed against the most profitable trader on the other side (ADL).
      const crank = { caller: keeper.address, market: s.addrs.market, feed: s.addrs.feed, book: m.book }
      const resting = [...(s.book?.bids ?? []), ...(s.book?.asks ?? [])].some((o) => o.owner === trader)
      if (equity < initial && resting) {
        if (await tx('cancel risky orders', [await ix('perps', 'cancel_risky_orders', { ...crank, splines: m.splines, trader })], keeper)) log(`cancelled risky orders of ${trader} on ${s.addrs.result}`)
      }
      if (equity < initial * 0.5) {
        log(`liquidating ${trader} on ${s.addrs.result}: equity ${equity.toFixed(2)}, maintenance ${(initial * 0.5).toFixed(2)}`)
        const liq = await tx('liquidate', [await ix('perps', 'liquidate', {
          ...crank, splines: m.splines, trader, backstop, vault, caller_usdc: c.keeperUsdc,
        }, { lots: BigInt(Math.abs(lots)) }, makerAccounts(s, trader))], keeper)
        if (!liq && await tx('backstop', [await ix('perps', 'backstop', { ...crank, trader, backstop })], keeper)) log(`backstop took ${trader} on ${s.addrs.result}`)
        else if (!liq && equity < 0) {
          // ADL: the winner with the most unrealised profit times leverage on the other side.
          const winner = traders.filter((x) => x.address !== trader && !x.acct.has_spline).map((x) => {
            const q = x.acct.positions.find((y) => y.market === p.market && y.lots !== 0n && (y.lots > 0n) !== (p.lots > 0n))
            if (!q) return null
            const l = Number(q.lots)
            const up = (l > 0 ? l * mark * UNITS.ppm / 100 - Number(q.quote) : Number(q.quote) - Math.abs(l) * mark * UNITS.ppm / 100) / UNITS.share
            const lev = (Math.abs(l) / UNITS.lotsPerContract) * mark / Math.max(0.01, Number(x.acct.collateral) / UNITS.share + up)
            return up > 0 ? { address: x.address, score: up * lev } : null
          }).filter((x): x is { address: Address; score: number } => x !== null).sort((a, b) => b.score - a.score)[0]
          if (winner && await tx('adl', [await ix('perps', 'adl', { ...crank, loser: trader, winner: winner.address, backstop })], keeper)) log(`deleveraged ${trader} against ${winner.address} on ${s.addrs.result}`)
        }
      }
    }
    // Triggers: try each one the Feed may have set off; the program decides, and a refused simulation costs nothing.
    // Event triggers fire while the goal guard holds (the fast path usually beats this pass to it).
    for (const cond of acct.conditionals) {
      if (!cond.active) continue
      const s = byMarket.get(cond.market)
      if (!s?.feed || !s.market || s.feed.status === 2) continue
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
}

// ── The goal path ─────────────────────────────────────────────────────────────

/** Event triggers waiting on each Perps market, from the last scan (every PENDING_S, apart from the keeper pass). */
let pendingEvents = new Map<string, Pending[]>()
const PENDING_S = 3
let scanning = false

/**
 * The goal's transaction fires the triggers this list holds, so it is kept within a few
 * seconds of the chain on its own clock: the keeper pass waits behind every game's tick
 * and its own cranks, and a trigger armed in that gap would miss the goal it was armed for.
 */
async function scanPending(watched: Map<string, Watched>) {
  if (scanning) return
  scanning = true
  try {
    const markets = new Set<string>()
    for (const w of watched.values()) for (const s of w.cg?.sides ?? []) if (s.market && s.feed?.status !== 2) markets.add(s.addrs.market)
    if (!markets.size) { pendingEvents = new Map(); return }
    const events = new Map<string, Pending[]>()
    for (const { address: trader, acct } of await allTraders(rpc)) {
      for (const cond of acct.conditionals) {
        if (!cond.active || cond.trigger <= 2 || !markets.has(cond.market)) continue
        const list = events.get(cond.market) ?? []
        list.push({ trader, c: cond, lots: acct.positions.find((p) => p.market === cond.market)?.lots ?? 0n, armedAt: cond.trigger_price_ppm })
        events.set(cond.market, list)
      }
    }
    pendingEvents = events
  } catch (e) { log(`armed triggers: ${(e as Error).message}`) } finally { scanning = false }
}
/** A waiting event trigger, with the trader's position on its market when it was seen (to tell a fill from a trigger spent on an empty book). */
interface Pending { trader: Address; c: ConditionalAcct; lots: bigint; armedAt: number }
/** Triggers put in the goal's one transaction (a transaction holds 1,232 bytes); each one more gets its own transaction that puts the quotes up, fires it and pulls them. */
const IN_BUNDLE = 2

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
  triggers: number; fired: number; firedMs: number | null
  /** Fired triggers whose position moved: one that fires into an empty book is spent and fills nothing. */
  filled: number | null
  note?: string
}
const goalLog: GoalRec[] = []
const GOALS_FILE = path.join(process.cwd(), '.cache', 'goals.jsonl')

/** Every goal, one line each, for `pnpm goal:clock` to put against the scoreboard's own time. */
function saveGoal(rec: GoalRec) {
  try {
    mkdirSync(path.dirname(GOALS_FILE), { recursive: true })
    appendFileSync(GOALS_FILE, JSON.stringify({ ...rec, savedAt: new Date().toISOString() }) + '\n')
  } catch (e) { log(`goal not saved: ${(e as Error).message}`) }
}

/**
 * A goal, the moment any source shows it. For each of the game's Perps markets one
 * transaction, all or nothing: the house's quotes from before the price jump go back up,
 * the play lands, the event triggers armed before the jump fire against those quotes,
 * and the quotes come down again (the house requotes once the Feed is live at the new
 * price). A trigger armed after the jump is left: it fires into no quotes, fills nothing
 * and waits for the next play, so nobody arms one on a goal they have already seen.
 *
 * The pre-goal quotes are never left standing between transactions: anyone may call
 * trigger_conditional, so quotes left up for a moment would let a trigger armed after
 * the jump fire against them. Triggers past the first IN_BUNDLE each go in their own
 * transaction that puts the quotes up, fires that one trigger and pulls them again.
 */
async function onGoal(c: Ctx, w: Watched, sc: ScoreSeen) {
  const rec: GoalRec = {
    game: w.id, score: `${sc.home}-${sc.away}`, scorer: sc.side, source: SOURCE_LABEL[sc.source], seenAt: new Date(sc.seenAt).toISOString(),
    sentMs: null, onChainMs: null, triggers: 0, fired: 0, firedMs: null, filled: null,
  }
  goalLog.unshift(rec)
  goalLog.length = Math.min(goalLog.length, 50)
  status.goals = goalLog.slice(0, 10)
  const cg = w.cg
  if (!cg) { rec.note = 'game not read yet; the next pass sends it'; return }
  const t = now()
  const kind = sc.side === 'home' ? 1 : 2
  w.lastGoalAt = Date.now()
  const spent: (Pending & { market: Address })[] = []
  const skipped: string[] = []
  await Promise.all(cg.sides.map(async (side) => {
    const cf = side.feed
    if (!cf || cf.status === 2) return
    const valid = sc.side === 'home' ? sc.home > cf.score_home && sc.away === cf.score_away : sc.away > cf.score_away && sc.home === cf.score_home
    if (!valid) { rec.note = `on chain already ${cf.score_home}-${cf.score_away}`; return }
    const r = side.addrs.result
    const period = Math.max(cf.period, 1)
    const play = await ix('feed', 'play', { oracle: c.oracle.address, feed: side.addrs.feed }, { kind, score_home: sc.home, score_away: sc.away, period, ts: BigInt(Math.max(Number(cf.publish_ts), t)) })
    const after: FeedNow = { play_seq: cf.play_seq + 1, score_home: sc.home, score_away: sc.away, period, last_play: kind }

    // The quotes the triggers fill against: from before the jump if there was one lately, else the last ones.
    const pre = w.preJump.get(r)
    const quotes = pre && t - pre.at <= PRE_JUMP_S ? pre : (() => { const l = w.lastSpline.get(r); return l ? { at: t, args: l.args } : null })()
    const accts = side.market ? { authority: c.house.address, market: side.addrs.market, book: side.market.book, splines: side.market.splines, trader: c.houseTrader } : null
    const waiting = side.market && r !== 'share' ? (pendingEvents.get(side.addrs.market) ?? []).filter((p) => eventFires(p.c, after) === 'yes') : []
    const due = quotes ? waiting.filter((p) => p.armedAt < quotes.at) : []
    skipped.push(...waiting.filter((p) => !due.includes(p)).map(() => r))
    rec.triggers += due.length

    if (!accts || !quotes || !due.length) {
      const res = await landed(await blast([play], c.oracle))
      rec.sentMs ??= Date.now() - sc.seenAt
      if (!res.ok) { rec.note = `play on ${r}: ${res.err}`; return }
      w.plays.set(r, Math.max(w.plays.get(r) ?? 0, cf.play_seq + 1))
      rec.onChainMs = Math.min(rec.onChainMs ?? Infinity, res.at - sc.seenAt)
      return
    }
    const repost = await ix('perps', 'update_spline', accts, quotes.args)
    const pull = await ix('perps', 'update_spline', accts, pulledArgs(quotes.args.mid_ticks))
    const first = due.slice(0, IN_BUNDLE), rest = due.slice(IN_BUNDLE)
    const trig = (p: Pending) => triggerIx(c, side, p.trader, p.c.id)
    const head = [repost, play, ...(await Promise.all(first.map(trig))), pull]
    let res = await landed(await blast(head, c.oracle, [c.keeper, c.house]))
    rec.sentMs ??= Date.now() - sc.seenAt
    let fired = first
    if (!res.ok) {
      // Too big, or a trigger without the margin: the play alone, then each trigger in its own bundle.
      log(`  goal bundle on ${r} refused (${res.err}); the play, then each trigger on its own`)
      res = await landed(await blast([play], c.oracle))
      if (!res.ok) { rec.note = `play on ${r}: ${res.err}`; return }
      fired = []
      rest.unshift(...first)
    }
    w.plays.set(r, Math.max(w.plays.get(r) ?? 0, cf.play_seq + 1))
    rec.onChainMs = Math.min(rec.onChainMs ?? Infinity, res.at - sc.seenAt)
    let lastAt = fired.length ? res.at : 0
    if (rest.length) {
      // Quotes up, one trigger, quotes down: all or nothing, so the quotes never stand on their own.
      const outs = await Promise.all(rest.map(async (p) => landed(await blast([repost, await trig(p), pull], c.keeper, [c.house]))))
      fired = [...fired, ...rest.filter((_, i) => outs[i]!.ok)]
      lastAt = Math.max(lastAt, ...outs.filter((o) => o.ok).map((o) => o.at))
    }
    w.lastSpline.set(r, { t, mid: quotes.args.mid_ticks, args: quotes.args, pulled: true })
    w.preJump.delete(r)
    rec.fired += fired.length
    spent.push(...fired.map((p) => ({ ...p, market: side.addrs.market })))
    if (lastAt) rec.firedMs = Math.max(rec.firedMs ?? 0, lastAt - sc.seenAt)
  }))
  // A trigger that fills nothing isn't spent (it waits for the next play): count the ones whose position moved.
  if (spent.length) {
    const accts = await rpc.accounts([...new Set(spent.map((p) => p.trader))]).catch(() => null)
    if (accts) {
      const byTrader = new Map([...new Set(spent.map((p) => p.trader))].map((a, i) => [a, decode.trader(accts[i] ?? null)]))
      rec.filled = spent.filter((p) => (byTrader.get(p.trader)?.positions.find((x) => x.market === p.market)?.lots ?? 0n) !== p.lots).length
      if (rec.filled < spent.length) rec.note = `${spent.length - rec.filled} fired with nothing to fill against; they wait for the next play`
    }
  }
  if (skipped.length) rec.note = `${rec.note ? `${rec.note}; ` : ''}${skipped.length} armed after the price jump, left for the next play`
  status.goals = goalLog.slice(0, 10)
  const secs = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(2)} s`)
  saveGoal(rec)
  log(`GOAL ${w.id} ${rec.score} (${sc.side}) first seen by ${rec.source}: sent ${secs(rec.sentMs)} from detection, on chain ${secs(rec.onChainMs)} from detection, ${rec.fired}/${rec.triggers} triggers fired in ${secs(rec.firedMs)}, ${rec.filled ?? '?'} filled${rec.note ? ` (${rec.note})` : ''}`)
}

/**
 * A venue's winner price jumped: something happened that the scoreboards haven't shown yet.
 * Halt the game's Feeds and take the house's quotes down at once, keeping them for the goal's
 * transaction (onGoal), and hold publishing for 20 s, by when the goal, if it was one, has
 * usually reached a scoreboard.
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
  const ixs: Instruction[] = []
  for (const s of cg.sides) {
    if (!s.feed || s.feed.status !== 0) continue
    ixs.push(await ix('feed', 'halt', { oracle: c.oracle.address, feed: s.addrs.feed }, { ts: BigInt(Math.max(Number(s.feed.publish_ts), t)) }))
    const last = w.lastSpline.get(s.addrs.result)
    if (!s.market || !last || last.pulled) continue
    w.preJump.set(s.addrs.result, { at: t, args: last.args })
    w.lastSpline.set(s.addrs.result, { ...last, t, pulled: true })
    ixs.push(await ix('perps', 'update_spline', { authority: c.house.address, market: s.addrs.market, book: s.market.book, splines: s.market.splines, trader: c.houseTrader }, pulledArgs(last.mid)))
  }
  if (ixs.length) await blast(ixs, c.oracle, [c.house])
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
 * Status on 127.0.0.1 unless BOT_HOST says otherwise. With BOT_DRILL=1, POST /drill?game=<id>&side=home|away plays a pretend goal through
 * the fast path, as if a scoreboard had just shown it, to time the path end to end. It moves
 * that game's score on chain for good (a Feed's score only goes up): use a game you don't need.
 */
/** Whether a game id already has a Feed on chain (an earlier demo used it). */
async function demoTaken(id: string) { return (await rpc.account(await PDAS.feed(id, 0))) !== null }

/** The demo market's buttons. A new game costs the admin about 0.6 SOL of rent, so it waits for the last one to finish. */
/** A new demo game being made (by the button or the bot), so two requests make one game. */
let demoMaking: Promise<string | null> | null = null

async function demoAction(demo: import('../lib/server/demo').DemoControl, c: Ctx, action: string, side: string | null): Promise<string | null> {
  if (action === 'new') {
    if (demoMaking) return demoMaking
    demoMaking = demoStep(demo, c, action, side).finally(() => { demoMaking = null })
    return demoMaking
  }
  return demoStep(demo, c, action, side)
}

async function demoStep(demo: import('../lib/server/demo').DemoControl, c: Ctx, action: string, side: string | null): Promise<string | null> {
  const { endOf } = await import('../lib/server/demo')
  const now = Date.now()
  try {
    if (action === 'start') {
      // Kick off only with a Swing window trading, so Swing can be traded from the first play.
      const d = demo.state
      if (d && d.startedAt === null) {
        const start = windowStart(Math.floor(now / 1000))
        if (!(await rpc.account(await PDAS.swingMarket(await PDAS.feed(d.id, 3), start)))) {
          const left = start + WINDOW_S - Math.floor(now / 1000)
          return `The game is still being set up: Swing's first window opens in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}. Start it then.`
        }
      }
      demo.start(now)
    }
    else if (action === 'score') {
      if (side !== 'home' && side !== 'away') return 'Which side?'
      demo.score(side, now)
    } else if (action === 'end') demo.end(now)
    else if (action === 'new') {
      const d = demo.state
      // Already a fresh game waiting (the bot makes one after each game): nothing to do.
      if (d && d.startedAt === null) return null
      if (d && d.endedAt === null && now < endOf(d)) return 'This game is still on: press End the game first'
      // Just ended: give the bot a moment to put the result on chain (it takes about 4 s), then go on.
      if (d) { const wait = endOf(d) + DEMO_SETTLE_MS - now; if (wait > 0) await new Promise((r) => setTimeout(r, wait)) }
      if (demo.state !== d) return null
      if (Number(await rpc.lamports(c.admin.address)) < 1.2e9) return 'The demo needs more devnet SOL for a new game; try again later'
      log(`demo game ${(await demo.create(demoTaken, Date.now())).id}`)
    } else return 'Unknown action'
    log(`demo ${action}${side ? ` ${side}` : ''}`)
    return null
  } catch (e) { return (e as Error).message }
}

function serveStatus(hub: InstanceType<typeof import('../lib/server/live').LiveHub>, watched: ReadonlyMap<string, Watched>, demo: import('../lib/server/demo').DemoControl | null, c: Ctx) {
  const port = Number(process.env.BOT_PORT ?? process.env.PORT ?? 3101)
  if (!port) return
  // BOT_HOST=0.0.0.0 on a host whose health check reaches in (Railway); local runs stay on loopback.
  const host = process.env.BOT_HOST ?? '127.0.0.1'
  createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    const u = new URL(req.url ?? '/', 'http://x')
    // Off unless BOT_DRILL=1: a pretend goal moves a game's score on chain for good.
    if (req.method === 'POST' && u.pathname === '/drill' && process.env.BOT_DRILL === '1') {
      const game = u.searchParams.get('game') ?? '', side = u.searchParams.get('side') === 'away' ? 'away' : 'home'
      const feed = watched.get(game)?.cg?.sides.find((x) => x.feed)?.feed
      const sc = hub.drillGoal(game, side, feed ? { home: feed.score_home, away: feed.score_away } : undefined)
      res.statusCode = sc ? 200 : 404
      res.end(JSON.stringify(sc ?? { error: 'Not a game the bot is running' }))
      return
    }
    if (u.pathname === '/demo' || u.pathname.startsWith('/demo/')) {
      const key = process.env.DEMO_KEY
      if (key && req.headers['x-demo-key'] !== key) { res.statusCode = 401; res.end(JSON.stringify({ error: 'Wrong key' })); return }
      if (req.method === 'GET' && u.pathname === '/demo') { res.end(JSON.stringify({ state: demo?.state ?? null })); return }
      if (req.method !== 'POST' || !demo) { res.statusCode = 404; res.end(JSON.stringify({ error: 'The demo market isn’t running' })); return }
      void demoAction(demo, c, u.pathname.slice(6), u.searchParams.get('side')).then((err) => {
        res.statusCode = err ? 400 : 200
        res.end(JSON.stringify(err ? { error: err } : { ok: true }))
      })
      return
    }
    if (u.pathname === '/health') {
      const h = healthy()
      res.statusCode = h.ok ? 200 : 503
      res.end(JSON.stringify(h))
      return
    }
    status.sources = Object.fromEntries(hub.goals?.last ?? [])
    res.end(JSON.stringify(status, null, 2))
  }).listen(port, host, () => log(`status on http://${host}:${port} (/health for checks)`))
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
