'use client'

import clsx from 'clsx'
import { Fragment } from 'react'
import type { TranscriptLine, WordIntel } from '@/lib/model/types'
import { ago } from '@/lib/model/format'
import { wordRegex } from '@/lib/model/words'
import { Panel } from './kit'

export function Intel({ i }: { i: WordIntel }) {
  return (
    <div className="mt-4 space-y-2.5 border-t border-line pt-3 text-xs">
      {i.player && (
        <p className="text-second">
          {i.player.name}, {i.player.team}. {i.player.status ? <strong>Listed as {i.player.status.toLowerCase()}.</strong> : 'Not on the injury report.'}
        </p>
      )}
      {i.rate && <p className="text-muted">In the last {i.rate.markets} markets on this league, {i.rate.said} of {i.rate.total} words were said.</p>}
      {i.past && i.past.total > 0 && (
        <p className="flex flex-wrap items-center gap-1.5 text-second">
          Said in {i.past.said} of {i.past.total} past {i.past.total === 1 ? 'market' : 'markets'}
          {i.past.recent.map((y, n) => <span key={n} className={clsx('flex size-5 items-center justify-center rounded text-[10px] font-medium', y ? 'bg-up text-white' : 'bg-black/[0.06] text-muted')}>{y ? 'Y' : 'N'}</span>)}
        </p>
      )}
      {i.headlines.length > 0 ? (
        <ul className="space-y-0.5">
          {i.headlines.slice(0, 4).map((h) => (
            <li key={h.url}>
              <a href={h.url} target="_blank" rel="noopener noreferrer" className="block py-1.5 leading-snug text-second hover:text-ink">
                <Highlight text={h.title} words={[i.label]} /> <span className="text-muted" suppressHydrationWarning>{h.source}, {ago(h.at)}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : <p className="text-muted">No headline with this word in the last 3 days.</p>}
    </div>
  )
}

export function Transcript({ lines, words }: { lines: TranscriptLine[]; words: string[] }) {
  if (!lines.length) return null
  const last = [...lines].sort((a, b) => b.seq - a.seq).slice(0, 8)
  return (
    <Panel title="On the broadcast">
      <ol aria-live="polite" className="space-y-2.5">
        {last.map((l, i) => (
          <li key={l.id} className={clsx('flex gap-3 text-sm leading-relaxed animate-line-in', i === 0 ? 'text-ink' : 'text-muted')}>
            <span className="w-16 shrink-0 text-xs leading-[1.65] text-muted tabular-nums">{l.clock}</span>
            <span><Highlight text={l.text} words={words} /></span>
          </li>
        ))}
      </ol>
    </Panel>
  )
}

/** Split text around whole-word matches. Exported for tests. */
export function splitMatches(text: string, words: string[]): { text: string; hit: boolean }[] {
  const re = wordRegex(words)
  if (!re) return [{ text, hit: false }]
  const out: { text: string; hit: boolean }[] = []
  let at = 0
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), hit: false })
    out.push({ text: m[0], hit: true })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false })
  return out
}

export function Highlight({ text, words }: { text: string; words: string[] }) {
  return <>{splitMatches(text, words).map((p, i) => p.hit
    ? <mark key={i} className="rounded bg-accent/10 px-0.5 font-medium text-accent">{p.text}</mark>
    : <Fragment key={i}>{p.text}</Fragment>)}</>
}
