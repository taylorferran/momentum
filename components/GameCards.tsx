'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage, Game, GameInfo } from '@/lib/model/types'
import { homeFirst } from '@/lib/matching/teams'
import { Panel } from './kit'

const OUT = /out|reserve|suspend|doubt/i

export function InfoCard({ game: g, info }: { game: Game; info: GameInfo | undefined }) {
  const [all, setAll] = useState(false)
  if (!info) return null
  const sides = homeFirst(g.league) ? ['home', 'away'] as const : ['away', 'home'] as const
  const injuries = [...info.injuries].sort((a, b) => Number(OUT.test(b.status)) - Number(OUT.test(a.status)))
  const b = info.book
  if (!injuries.length && !info.form && !b && !info.venue && !info.series) return null
  return (
    <Panel title="Before you watch">
      <dl className="mt-2 space-y-1.5 text-sm">
        {info.venue && <Line k="Venue" v={info.venue} />}
        {!!g.tv?.length && <Line k="TV" v={g.tv.join(', ')} />}
        {info.series && <Line k="Season series" v={info.series} />}
        {b && <Line k={g.status === 'scheduled' ? b.provider : `${b.provider}, before the start`} v={[
          b.spread !== null ? `${g.home.short} ${b.spread > 0 ? '+' : ''}${b.spread}` : null,
          b.total !== null ? `total ${b.total}` : null,
        ].filter(Boolean).join(', ') || 'No line'} />}
        {sides.map((s) => (
          <div key={s} className="flex items-baseline justify-between gap-4">
            <dt className="text-muted">{g[s].short}{info.records[s] ? `, ${info.records[s]}` : ''}</dt>
            <dd className="flex gap-1" aria-label={`Last games: ${info.form?.[s] ?? 'unknown'}`}>
              {[...(info.form?.[s] ?? '')].slice(0, 5).map((r, i) => (
                <span key={i} className={`flex size-6 items-center justify-center rounded-full text-[10px] font-medium ${r === 'W' ? 'pill-on' : 'bg-black/[0.06] text-muted'}`}>{r}</span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      {injuries.length > 0 && (
        <>
          <h3 className="mt-4 text-xs font-medium text-muted">Injuries</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {(all ? injuries : injuries.slice(0, 6)).map((i) => (
              <li key={`${i.side}${i.name}`} className="flex items-baseline justify-between gap-4">
                <span className="min-w-0 truncate">{i.name} <span className="text-xs uppercase text-muted">{g[i.side].code}</span></span>
                <span className="shrink-0 text-xs text-second">{i.status}</span>
              </li>
            ))}
          </ul>
          {injuries.length > 6 && <button onClick={() => setAll(!all)} className="h-11 text-xs font-medium text-second hover:text-ink">{all ? 'Show fewer' : `Show ${injuries.length - 6} more`}</button>}
        </>
      )}
    </Panel>
  )
}

const Line = ({ k, v }: { k: string; v: string }) => (
  <div className="flex items-baseline justify-between gap-4"><dt className="text-muted">{k}</dt><dd className="text-right">{v}</dd></div>
)

/** Mentioned's chat for this game, read only here. */
export function ChatCard({ chat, url }: { chat: ChatMessage[]; url: string | null }) {
  const list = useMemo(() => [...chat].sort((a, b) => a.at.localeCompare(b.at)), [chat])
  const box = useRef<HTMLOListElement>(null)
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight }, [list.length])
  if (!list.length) return null
  return (
    <Panel title="Chat on Mentioned">
      <ol ref={box} className="mt-2 max-h-64 space-y-2 overflow-y-auto overscroll-contain">
        {list.map((c) => (
          <li key={c.id} className="text-sm leading-snug [overflow-wrap:anywhere]"><span className="font-medium">{c.name}</span> <span className="text-second">{c.text}</span></li>
        ))}
      </ol>
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className="pill mt-4 flex h-11 items-center justify-center rounded-full text-sm font-medium text-second">Join the chat on Mentioned</a>}
    </Panel>
  )
}
