// A venue that is switched off is taken out of what a viewer receives, whatever
// produced it (live or a replay): its markets, positions, feed lines and prices,
// and, for Mentioned, the words, transcript, word news and chat.

import type { Records, Venue } from './types'

export function withoutVenues<T extends Records>(s: T, off: ReadonlySet<Venue>): T {
  if (!off.size) return s
  const keep = <V>(r: Record<string, V>, ok: (v: V) => boolean) =>
    Object.fromEntries(Object.entries(r).filter(([, v]) => ok(v))) as Record<string, V>
  const hiddenMarket = (id: string) => off.has(id.split(':')[0] as Venue)
  const noWords = off.has('mentioned')
  return {
    ...s,
    games: Object.fromEntries(Object.entries(s.games).map(([k, g]) => [k, g.venues ? { ...g, venues: g.venues.filter((v) => !off.has(v)) } : g])),
    markets: keep(s.markets, (m) => !off.has(m.venue)),
    positions: keep(s.positions, (p) => !off.has(p.venue)),
    events: keep(s.events, (e) => !off.has(e.source as Venue) && !(noWords && e.kind === 'word') && !e.marketIds?.some(hiddenMarket)),
    // Profit lines are drawn from every position, hidden ones included.
    series: keep(s.series, (p) => !hiddenMarket(p.key) && !p.key.startsWith('pnl:')),
    ...(noWords ? { words: {}, lines: {}, intel: {}, chat: {} } : {}),
  }
}
