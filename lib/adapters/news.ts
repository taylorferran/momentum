// SERVER-ONLY. Headlines from Google News' public RSS search (no key). For a demo:
// a public launch needs a licensed feed. Only titles, sources and links are used.

import type { Headline } from '../model/types'
import { mentions } from '../model/words'
import { RateGate, UpstreamError } from '../server/http'

const gate = new RateGate(1_200)
const MAX_BYTES = 600_000

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export const decode = (s: string) => s
  .replace(/^<!\[CDATA\[|\]\]>$/g, '')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    const n = e[0] === '#' ? (e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : null
    if (n !== null) return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''
    return ENTITY[e.toLowerCase()] ?? all
  })

/** Items of an RSS document. Only https links survive. */
export function parseRss(xml: string): Headline[] {
  const out: Headline[] = []
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (t: string) => decode(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(item!)?.[1]?.trim() ?? '')
    const source = tag('source')
    const url = tag('link')
    const at = Date.parse(tag('pubDate'))
    // "Headline - Outlet": the outlet is shown on its own.
    const raw = tag('title')
    const title = source && raw.endsWith(` - ${source}`) ? raw.slice(0, -source.length - 3) : raw
    if (!title || !url.startsWith('https://') || !Number.isFinite(at)) continue
    out.push({ title, url, source, at: new Date(at).toISOString() })
  }
  return out
}

async function search(q: string): Promise<Headline[]> {
  return gate.run(async () => {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store' }).catch((e: Error) => {
      throw new UpstreamError(`news.google.com unreachable (${e.name})`, 0)
    })
    if (!res.ok) throw new UpstreamError(`news.google.com answered ${res.status}`, res.status)
    const xml = await res.text()
    if (xml.length > MAX_BYTES) throw new UpstreamError('news.google.com sent too much', 200)
    return parseRss(xml)
  })
}

/** Betting tips, promos and listings: not news about the game. */
const JUNK = /promo code|bonus|live ?stream|en vivo|how to watch|where to watch|\bodds\b|best bets?|prop bets?|\bprops\b|\bpicks?\b|predictions?|parlay|most popular bets|spread,|game summary|tickets|\bDAZN\b|promo\b|sportsbook|fantasy/i

const unique = (list: Headline[]) => {
  const seen = new Set<string>()
  return list.filter((h) => {
    const k = h.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    return !seen.has(k) && seen.add(k)
  })
}
const newest = (a: Headline, b: Headline) => b.at.localeCompare(a.at)

export interface NewsTeam { names: string[] }

const names = (title: string, t: NewsTeam) => t.names.some((n) => mentions(title, n))

/** Headlines that name either team. Search results that only match in the body are dropped. */
export async function gameHeadlines(home: NewsTeam, away: NewsTeam, sport: string): Promise<Headline[]> {
  const q = `("${away.names[0]}" OR "${home.names[0]}") ${sport} when:2d`
  const list = (await search(q)).filter((h) => names(h.title, home) || names(h.title, away))
  // One that names both is about this game.
  const both = (h: Headline) => Number(names(h.title, home) && names(h.title, away))
  return unique(list.filter((h) => !JUNK.test(h.title))).sort((a, b) => both(b) - both(a) || newest(a, b)).slice(0, 20).sort(newest)
}

/** Headlines whose title has the word and, unless the word is one of their players, a team. */
export async function wordHeadlines(word: string, home: NewsTeam, away: NewsTeam, isPlayer: boolean): Promise<Headline[]> {
  const list = await search(`"${word}" ("${away.names[0]}" OR "${home.names[0]}") when:3d`)
  return unique(list.filter((h) => !JUNK.test(h.title) && mentions(h.title, word) && (isPlayer || names(h.title, home) || names(h.title, away)))).sort(newest)
}
