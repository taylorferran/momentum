// The replay engine: a fixture plus a position on its timeline. Deterministic:
// the state at time t depends only on the fixture, t, and the paper trades made
// before t. Seeking rebuilds from the start. No timers here; the session that
// owns an engine moves it.

import type { Game, Market, Records, TranscriptLine, UnifiedPosition, WordState } from '../model/types'
import { exposure } from '../model/exposure'
import { SeriesBuf } from '../model/series'
import { GameExtras } from '../server/extras'
import { emptyRecords, VENUES } from '../model/types'
import { displayWord } from '../model/format'
import { estimateSellReturn, impliedYesPrice, redeemPayoutBaseUnits, sharesForUsdc } from '../amm/math'
import { poolWord, quoteBuy } from '../amm/quote'
import { MAX_POSITION_USDC, MIN_BUY_USDC, USDC } from '../amm/config'
import type { Fixture, FixtureEvent } from './fixture'

const MAX_LINES = 30
const PNL_EVERY_MS = 10_000

interface Holding { id: string; marketId: string; side: 'yes' | 'no'; contracts: number; costUsd: number }
export interface PaperTrade { t: number; marketId: string; side: 'yes' | 'no'; stake: bigint; shares: bigint; total: bigint }

export class TradeError extends Error {}

export class ReplayEngine {
  private t = 0
  private cursor = 0
  private games = new Map<string, Game>()
  private markets = new Map<string, Market>()
  private words = new Map<string, WordState>()
  private lines: TranscriptLine[] = []
  private holdings = new Map<string, Holding>()
  private trades: PaperTrade[] = []
  private extras = new Map<string, GameExtras>()
  private pnl = new Map<string, SeriesBuf>()
  private pnlAt = 0
  private readonly startMs: number
  /** A rebuilt game brings its own plays; a scripted one only has scores. */
  private readonly hasFeed: boolean

  constructor(readonly fixture: Fixture) {
    this.startMs = Date.parse(fixture.startIso)
    this.hasFeed = fixture.events.some((e) => e.type === 'feed')
    this.reset()
  }

  get time() { return this.t }
  /** The moment in the game's own time. */
  get clock() { return new Date(this.startMs + this.t).toISOString() }
  get duration() { return this.fixture.durationMs }

  private reset() {
    const f = structuredClone(this.fixture)
    this.t = 0
    this.cursor = 0
    this.lines = []
    this.games = new Map(f.games.map((g) => [g.id, g as Game]))
    this.markets = new Map(f.markets.map((m) => [m.id, m as Market]))
    this.holdings = new Map(f.holdings.map((h) => [h.id, h]))
    this.words = new Map(f.markets.filter((m) => m.kind === 'word').map((m) => [m.id, {
      id: m.id, gameId: m.gameId, marketId: m.id, label: m.title, status: 'waiting', count: 0, threshold: 1,
    } satisfies WordState]))
    for (const m of this.markets.values()) this.reprice(m)
    for (const g of this.games.values()) {
      g.venues = VENUES.filter((v) => [...this.markets.values()].some((m) => m.gameId === g.id && m.venue === v))
      const x = new GameExtras(g.id)
      x.info = f.info?.find((i) => i.id === g.id) ?? null
      this.extras.set(g.id, x)
    }
    for (const w of this.words.values()) this.extras.get(w.gameId)!.seeWord(w, this.games.get(w.gameId)!, this.startMs)
    for (const m of this.markets.values()) this.observe(m, 0)
    this.pnl.clear()
    this.pnlAt = 0
    this.samplePnl(0)
  }

  /** Move to `t`. Backwards replays from the start and drops later paper trades. */
  seek(t: number) {
    const target = Math.max(0, Math.min(t, this.duration))
    if (target < this.t) {
      const keep = this.trades.filter((x) => x.t <= target)
      this.trades = []
      this.reset()
      for (const trade of keep) {
        this.advance(trade.t)
        this.applyTrade(trade)
      }
    }
    this.advance(target)
  }

  restart() {
    this.trades = []
    this.reset()
  }

  /** The next moment worth watching: a word locking or the score changing. */
  nextMoment(): number | null {
    const e = this.fixture.events.find((x) => x.t > this.t
      && (x.type === 'lock' || (x.type === 'feed' ? x.moment : x.type === 'score' && !this.hasFeed)))
    return e?.t ?? null
  }

  private advance(target: number) {
    const ev = this.fixture.events
    const next = () => ev[this.cursor]
    for (;;) {
      const e = next()
      const grid = this.pnlAt + PNL_EVERY_MS
      if (e && e.t <= target && e.t <= grid) {
        this.cursor++
        this.apply(e)
      } else if (grid <= target) {
        this.pnlAt = grid
        this.samplePnl(grid)
      } else break
    }
    this.t = target
  }

  private observe(m: Market, t: number) {
    this.extras.get(m.gameId)?.observe(m, this.games.get(m.gameId)!, true, this.startMs + t)
  }

  private samplePnl(t: number) {
    for (const g of this.games.values()) {
      const mine = [...this.holdings.values()].filter((h) => this.markets.get(h.marketId)?.gameId === g.id).map((h) => this.position(h))
      const e = exposure(mine)
      if (e.pnlUsd === null) continue
      let line = this.pnl.get(g.id)
      if (!line) this.pnl.set(g.id, (line = new SeriesBuf(`pnl:${g.id}`, g.id)))
      line.push(Math.floor((this.startMs + t) / 1000), Math.round(e.pnlUsd * 100) / 100)
    }
  }

  private apply(e: FixtureEvent) {
    if (e.type === 'score') {
      const g = this.games.get(e.gameId)!
      const was = g.score
      g.score = e.score
      g.status = e.status
      const x = this.extras.get(g.id)!
      x.onStart(g)
      if (!this.hasFeed && was && (was.home !== e.score.home || was.away !== e.score.away)) {
        const scorer = e.score.home > was.home ? g.home : g.away
        x.add({
          id: `score:${e.t}`, at: new Date(this.startMs + e.t).toISOString(), kind: 'score', source: 'espn',
          title: `${scorer.short} score`, detail: `${g.away.short} ${e.score.away}, ${g.home.short} ${e.score.home}`,
          clock: [e.score.period, e.score.clock].filter(Boolean).join(' ') || undefined, score: [e.score.away, e.score.home],
        })
      }
      return
    }
    if (e.type === 'feed') {
      this.extras.get(e.gameId)!.add({ ...e.event, at: e.event.at ?? new Date(this.startMs + e.t).toISOString() })
      return
    }
    if (e.type === 'win') {
      this.games.get(e.gameId)!.homeWin = e.homeWin
      this.extras.get(e.gameId)!.line(`win:${e.gameId}`).push(Math.floor((this.startMs + e.t) / 1000), e.homeWin)
      return
    }
    if (e.type === 'line') {
      this.lines.push({ id: `l${this.cursor}`, gameId: e.gameId, seq: this.cursor, text: e.text, clock: e.clock })
      if (this.lines.length > MAX_LINES) this.lines.shift()
      return
    }
    const m = this.markets.get(e.marketId)!
    const w = this.words.get(m.id)
    switch (e.type) {
      case 'price':
        if (m.status !== 'resolved') { m.yesPrice = e.yes; m.noPrice = e.no }
        this.observe(m, e.t)
        return
      case 'amm':
        if (m.amm) { m.amm.yesQty = e.yesQty; m.amm.noQty = e.noQty; this.reprice(m) }
        this.observe(m, e.t)
        return
      case 'flow': {
        if (!m.amm || m.status !== 'open') return
        const shares = sharesForUsdc(poolWord(m.amm), BigInt(m.amm.b), e.side === 'yes' ? 'YES' : 'NO', toBase(e.usd))
        this.addShares(m, e.side, shares)
        m.volume = (m.volume ?? 0) + e.usd
        this.observe(m, e.t)
        return
      }
      case 'lock':
        if (m.status !== 'resolved') m.status = 'locked'
        if (w) Object.assign(w, {
          status: 'locked', count: w.count + 1, snippet: e.snippet, clock: e.clock,
          lockedAt: new Date(this.startMs + e.t).toISOString(),
        })
        if (w) this.extras.get(m.gameId)!.seeWord(w, this.games.get(m.gameId)!, this.startMs + e.t)
        return
      case 'close':
        if (m.status === 'open') m.status = 'closed'
        return
      case 'resolve':
        m.status = 'resolved'
        m.outcome = e.outcome
        m.yesPrice = e.outcome ? 1 : 0
        m.noPrice = e.outcome ? 0 : 1
        if (w) {
          w.status = e.outcome ? 'said' : 'not_said'
          if (e.snippet) w.snippet = e.snippet
          this.extras.get(m.gameId)!.seeWord(w, this.games.get(m.gameId)!, this.startMs + e.t)
        }
    }
  }

  private addShares(m: Market, side: 'yes' | 'no', shares: bigint) {
    if (!m.amm) return
    if (side === 'yes') m.amm.yesQty = String(BigInt(m.amm.yesQty) + shares)
    else m.amm.noQty = String(BigInt(m.amm.noQty) + shares)
    this.reprice(m)
  }

  private reprice(m: Market) {
    if (!m.amm || m.status === 'resolved') return
    m.yesPrice = impliedYesPrice(poolWord(m.amm), BigInt(m.amm.b))
    m.noPrice = 1 - m.yesPrice
  }

  private spent(marketId: string, side: 'yes' | 'no'): bigint {
    let sum = 0n
    for (const h of this.holdings.values()) if (h.marketId === marketId && h.side === side) sum += toBase(h.costUsd)
    return sum
  }

  /** A paper buy against the replay's own pool, under the real market's limits. */
  buy(marketId: string, side: 'yes' | 'no', stake: bigint): PaperTrade {
    const m = this.markets.get(marketId)
    if (!m?.amm) throw new TradeError('Only Mentioned words can be traded here')
    if (m.status === 'locked') throw new TradeError('This word has already been said, so trading is closed')
    if (m.status !== 'open') throw new TradeError('Trading is closed for this word')
    if (stake < MIN_BUY_USDC) throw new TradeError(`The smallest buy is $${(Number(MIN_BUY_USDC) / USDC).toFixed(2)}`)
    if (this.spent(marketId, side) + stake > MAX_POSITION_USDC) {
      throw new TradeError(`The limit is $${Number(MAX_POSITION_USDC) / USDC} per word and side`)
    }
    const q = quoteBuy(m.amm, side, stake)
    if (!q) throw new TradeError('That amount is too small')
    const trade: PaperTrade = { t: this.t, marketId, side, stake, shares: q.shares, total: q.total }
    this.applyTrade(trade)
    return trade
  }

  private applyTrade(trade: PaperTrade) {
    const m = this.markets.get(trade.marketId)
    if (!m) return
    this.trades.push(trade)
    this.addShares(m, trade.side, trade.shares)
    m.volume = (m.volume ?? 0) + Number(trade.total) / USDC
    const existing = [...this.holdings.values()].find((h) => h.marketId === trade.marketId && h.side === trade.side)
    const contracts = Number(trade.shares) / USDC
    const costUsd = Number(trade.total) / USDC
    if (existing) {
      existing.contracts += contracts
      existing.costUsd += costUsd
    } else {
      const id = `paper:${trade.marketId}:${trade.side}`
      this.holdings.set(id, { id, marketId: trade.marketId, side: trade.side, contracts, costUsd })
    }
  }

  private position(h: Holding): UnifiedPosition {
    const m = this.markets.get(h.marketId)!
    const w = this.words.get(m.id)
    const mark = h.side === 'yes' ? m.yesPrice : m.noPrice ?? (m.yesPrice === null ? null : 1 - m.yesPrice)
    let value: number | null = mark === null ? null : h.contracts * mark
    if (m.amm) {
      const units = toBase(h.contracts)
      const won = m.outcome === (h.side === 'yes')
      value = m.status === 'resolved'
        ? won ? Number(redeemPayoutBaseUnits(units, m.amm.rakeBps)) / USDC : 0
        : Number(estimateSellReturn(poolWord(m.amm), BigInt(m.amm.b), h.side === 'yes' ? 'YES' : 'NO', units)) / USDC
    }
    const g = this.games.get(m.gameId)
    return {
      id: h.id, venue: m.venue, gameId: m.gameId, marketId: m.id,
      marketTitle: m.kind === 'word' ? displayWord(m.title) : m.title,
      subtitle: g ? `${g.away.short} at ${g.home.short}` : undefined,
      side: h.side, word: m.kind === 'word' ? m.title : undefined,
      contracts: h.contracts, avgPriceUsd: h.costUsd / h.contracts, markPriceUsd: mark,
      costUsd: h.costUsd, valueUsd: value, pnlUsd: value === null ? null : value - h.costUsd,
      status: m.status === 'resolved' ? (m.outcome === (h.side === 'yes') ? 'claimable' : 'settled')
        : m.status === 'locked' ? 'locked' : 'open',
      lockedAt: w?.lockedAt, lockSnippet: w?.snippet, url: m.url,
    }
  }

  /** Games and positions always; one game's markets, words and transcript when asked. */
  records(gameId: string | null): Records {
    const out = emptyRecords()
    for (const g of this.games.values()) out.games[g.id] = structuredClone(g)
    for (const h of this.holdings.values()) out.positions[h.id] = this.position(h)
    // The front page needs the words, not the rest.
    if (!gameId) {
      for (const m of this.markets.values()) if (m.kind === 'word') out.markets[m.id] = structuredClone(m)
      for (const w of this.words.values()) out.words[w.id] = { ...w }
    } else {
      const x = this.extras.get(gameId)
      const keys = new Set([...this.markets.keys(), `win:${gameId}`])
      x?.write(out, keys)
      for (const part of this.pnl.get(gameId)?.parts() ?? []) out.series[part.id] = part
      for (const m of this.markets.values()) if (m.gameId === gameId) out.markets[m.id] = { ...structuredClone(m), base: x?.base(m.id) }
      for (const w of this.words.values()) if (w.gameId === gameId) out.words[w.id] = { ...w }
      for (const l of this.lines) if (l.gameId === gameId) out.lines[l.id] = l
    }
    return out
  }
}

const toBase = (n: number) => BigInt(Math.round(n * USDC))
