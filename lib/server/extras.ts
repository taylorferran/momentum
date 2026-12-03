// SERVER-ONLY. Everything around one watched game's markets: the live feed, price
// lines, headlines, injuries, word notes and chat. Filled by the hub's pollers,
// shared by every viewer of the game.

import type { ChatMessage, FeedEvent, Game, GameInfo, Headline, Market, Records, WordIntel, WordState } from '../model/types'
import { cents, displayWord } from '../model/format'
import { MoveDetector } from '../model/moves'
import { SeriesBuf, valueAt, type Point } from '../model/series'
import { mentions } from '../model/words'
import { keyPlays, type GameDetail } from '../adapters/espn'
import { VENUE_LABEL } from '../model/types'

const MAX_EVENTS = 160
/** Per kind, so a busy one can't push the rest out. */
const KEEP: Record<FeedEvent['kind'], number> = { score: 50, play: 40, move: 40, trade: 40, news: 20, injury: 20, word: 20, status: 20 }
const MAX_LINES = 18
const RECENT_MS = 48 * 3600_000

export class GameExtras {
  private events = new Map<string, FeedEvent>()
  private lines = new Map<string, SeriesBuf>()
  private moves = new MoveDetector()
  private bases = new Map<string, NonNullable<Market['base']>>()
  private injuries: Map<string, string> | null = null
  private wordStatus = new Map<string, WordState['status']>()
  private headlines: Headline[] = []
  readonly intel = new Map<string, WordIntel>()
  chat: ChatMessage[] = []
  info: GameInfo | null = null
  detail: GameDetail | null = null
  version = 0

  constructor(readonly gameId: string) {}

  add(e: Omit<FeedEvent, 'gameId'>) {
    if (!Number.isFinite(Date.parse(e.at))) return
    const had = this.events.get(e.id)
    const next: FeedEvent = { ...e, gameId: this.gameId }
    if (had && JSON.stringify(had) === JSON.stringify(next)) return
    this.events.set(e.id, next)
    if (this.events.size > MAX_EVENTS * 2) this.trim()
    this.version++
  }

  has(id: string) { return this.events.has(id) }

  private trim() {
    const n = new Map<string, number>()
    const sorted = [...this.events.values()].sort((a, b) => b.at.localeCompare(a.at))
    const keep = sorted.filter((e) => {
      const c = (n.get(e.kind) ?? 0) + 1
      n.set(e.kind, c)
      return c <= KEEP[e.kind]
    })
    this.events = new Map(keep.slice(0, MAX_EVENTS).map((e) => [e.id, e]))
  }

  line(key: string): SeriesBuf {
    let s = this.lines.get(key)
    if (!s) this.lines.set(key, (s = new SeriesBuf(key, this.gameId)))
    return s
  }

  hasLine(key: string) { return this.lines.has(key) }

  // ── Prices ─────────────────────────────────────────────

  /** A fresh live price. Adds to the line when the market is charted, and reports real moves. */
  observe(m: Market, g: Game, charted: boolean, now = Date.now()) {
    if (m.yesPrice === null || m.status === 'resolved' || m.status === 'closed') return
    const t = Math.floor(now / 1000)
    if (!this.bases.has(m.id)) this.bases.set(m.id, { price: m.yesPrice, at: new Date(now).toISOString() })
    // A last trade can be hours old: it is a point when it traded, not a price now.
    if (m.priceBasis === 'last-trade' || m.priceBasis === 'share-of-picks') return
    if (charted && this.line(m.id).push(t, m.yesPrice)) this.version++
    // The other side of a two-way bet moves by the same amount: one entry for both.
    const mirrored = m.pick === 'away' && (m.kind === 'spread' || (m.kind === 'winner' && g.league !== 'epl'))
    if (!noisy(m) && !mirrored) {
      const mv = this.moves.see(m.id, m.yesPrice, t)
      if (mv) this.addMove(m, g, mv.from, mv.to, now)
    }
  }

  private addMove(m: Market, g: Game, from: number, to: number, now: number) {
    const name = m.kind === 'word' ? displayWord(m.title) : m.title
    this.add({
      id: `move:${m.id}:${Math.floor(now / 1000)}`, at: new Date(now).toISOString(), kind: 'move', source: m.venue,
      title: `${name} ${to > from ? 'up' : 'down'} to ${cents(to)}`, detail: `${VENUE_LABEL[m.venue]}, from ${cents(from)}`,
      marketIds: m.venue === 'polymarket' && /-[01]$/.test(m.id) ? [m.id, m.id.slice(0, -1) + (m.id.endsWith('0') ? '1' : '0')] : [m.id], from, to, url: m.url ?? undefined,
      clock: g.status === 'live' && g.score?.period ? `${g.score.period} ${g.score.clock ?? ''}`.trim() : undefined,
    })
  }

  /** A market's history from its source, and the price it is measured from. */
  backfill(id: string, g: Game, history: Point[], now = Date.now()) {
    if (!history.length) return
    this.line(id).backfill(history)
    const start = Date.parse(g.startsAt)
    // Since the start once it has started, since yesterday before that.
    const from = now >= start ? start : now - 24 * 3600_000
    const p = valueAt(history, from / 1000) ?? history[0]![1]
    const at = Math.max(from, history[0]![0] * 1000)
    this.bases.set(id, { price: p, at: new Date(at).toISOString() })
    this.version++
  }

  /** The tip-off price replaces whatever it was measured from before, once. */
  private rebased = false
  onStart(g: Game) {
    if (this.rebased || g.status !== 'live') return
    this.rebased = true
    const t = Date.parse(g.startsAt) / 1000
    for (const id of this.bases.keys()) {
      const p = valueAt(this.lines.get(id)?.points ?? [], t)
      if (p !== null) this.bases.set(id, { price: p, at: g.startsAt })
    }
  }

  base(id: string) { return this.bases.get(id) }

  // ── The game itself ────────────────────────────────────

  setDetail(g: Game, d: GameDetail, records: GameInfo['records']) {
    this.detail = d
    this.info = {
      id: g.id, venue: d.venue, injuries: d.injuries.slice(0, 40), form: d.form, records, series: d.series, book: d.book,
    }
    for (const { play: p, kind } of keyPlays(g.league, d.plays)) {
      this.add({
        id: `play:${p.id}`, at: p.at, kind, source: 'espn', title: p.text, clock: p.clock, score: [p.away, p.home],
        detail: kind === 'score' ? `${g.away.short} ${p.away}, ${g.home.short} ${p.home}` : undefined,
      })
    }
    if (d.plays.some((p) => p.homeWin !== null)) {
      const line = this.line(`win:${g.id}`)
      for (const p of d.plays) if (p.homeWin !== null) line.push(Math.floor(Date.parse(p.at) / 1000), p.homeWin)
    }
    const now = new Map(d.injuries.map((i) => [`${i.side}:${i.name}`, i.status]))
    for (const i of d.injuries) {
      const was = this.injuries?.get(`${i.side}:${i.name}`)
      const fresh = i.at && Date.now() - Date.parse(i.at) < RECENT_MS
      // On first sight only what's recent is news; after that, any change is.
      if (this.injuries ? was === i.status : !fresh) continue
      this.add({
        id: `injury:${i.side}:${i.name}:${i.status}`, at: this.injuries ? new Date().toISOString() : i.at!, kind: 'injury', source: 'espn',
        title: `${i.name} is ${i.status.toLowerCase()}`, detail: this.injuries && was ? `${g[i.side].name}, was ${was.toLowerCase()}` : g[i.side].name,
      })
    }
    this.injuries = now
    this.version++
  }

  setHeadlines(list: Headline[], words: Market[]) {
    this.headlines = list
    for (const h of list) this.addNews(h, words)
  }

  addNews(h: Headline, words: Market[]) {
    const about = words.filter((w) => w.venue === 'mentioned' && mentions(h.title, w.title))
    this.add({
      id: `news:${h.url.slice(-48)}`, at: h.at, kind: 'news', source: 'news', title: h.title, detail: h.source, url: h.url,
      marketIds: about.length ? about.map((w) => w.id) : undefined,
    })
  }

  get news(): readonly Headline[] { return this.headlines }

  /** A word's status changing is the event the whole screen is for. */
  seeWord(w: WordState, g: Game, now = Date.now()) {
    const was = this.wordStatus.get(w.id)
    this.wordStatus.set(w.id, w.status)
    if (was === undefined || was === w.status || w.status === 'waiting') return
    const name = `“${displayWord(w.label)}”`
    // Heard, locked and said are one story: it was said.
    if (w.status !== 'not_said' && was !== 'waiting') return
    this.add({
      id: `word:${w.id}:${w.status === 'not_said' ? 'no' : 'yes'}`, at: w.lockedAt ?? new Date(now).toISOString(), kind: 'word', source: 'mentioned',
      title: w.status === 'not_said' ? `${name} was not said` : `${name} was said`, detail: w.snippet, clock: w.clock, marketIds: [w.marketId],
      score: g.score ? [g.score.away, g.score.home] : undefined,
    })
  }

  // ── Out ────────────────────────────────────────────────

  /** `keys`: the lines this viewer should get. */
  write(out: Records, keys: ReadonlySet<string>) {
    this.trim()
    for (const e of this.events.values()) out.events[e.id] = e
    let n = 0
    for (const [key, line] of this.lines) {
      if (!keys.has(key) || line.points.length < 2) continue
      if (++n > MAX_LINES) break
      for (const p of line.parts()) out.series[p.id] = p
    }
    if (this.info) out.info[this.gameId] = this.info
    for (const [id, i] of this.intel) out.intel[id] = i
    for (const c of this.chat) out.chat[c.id] = c
  }
}

/** A wide, untraded book swings on one quote; that isn't a move. */
const noisy = (m: Market) => !!m.thin || m.pick === 'under'
  || (m.venue === 'polymarket' && m.kind !== 'winner' && (m.volume ?? 0) < (m.kind === 'prop' ? 20_000 : 2_000))
