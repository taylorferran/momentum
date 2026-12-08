'use client'

import { HOME } from '@/lib/site'
import clsx from 'clsx'
import { useState } from 'react'
import { useLive } from '@/lib/client/live'
import { msToClock } from '@/lib/model/format'

const SHORT = [1, 2, 5, 10]
const LONG = [1, 10, 30, 60]

export function ReplayBar() {
  const { state, replay, replaying, setReplaying } = useLive()
  const [drag, setDrag] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const r = state?.meta.replay
  if (!r) return null

  const run = (action: string, value?: number) => {
    setError(null)
    replay(action, value).catch((e: Error) => setError(e.message))
  }
  const t = drag ?? r.t
  const ended = r.t >= r.duration
  const commit = () => {
    if (drag === null) return
    run('seek', drag)
    setDrag(null)
  }

  return (
    <div className="fixed inset-x-0 bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-30 px-3 md:bottom-4">
      <div className="puff mx-auto flex max-w-4xl flex-wrap items-center gap-x-2 rounded-[20px] px-2.5 py-2 md:flex-nowrap">
        <button onClick={() => run(r.playing ? 'pause' : 'play')} aria-label={r.playing ? 'Pause replay' : ended ? 'Play again' : 'Play replay'}
          className="pill-accent flex size-10 shrink-0 items-center justify-center rounded-[12px]">
          <svg viewBox="0 0 24 24" className="size-5" fill="currentColor" aria-hidden>
            {r.playing ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M8 5v14l11-7z" />}
          </svg>
        </button>
        <button onClick={() => run('next')} className="pill h-10 shrink-0 rounded-[12px] px-4 text-[13px] font-medium">Next moment</button>
        <button onClick={() => run('restart')} className="h-10 shrink-0 rounded-[12px] px-2.5 text-[13px] font-medium text-muted hover:text-ink">Restart</button>
        {replaying && <button onClick={() => setReplaying(false, HOME)} className="hidden h-10 shrink-0 rounded-[12px] px-2.5 text-[13px] font-medium text-muted hover:text-ink lg:block">Back to live</button>}
        <div className="order-last flex w-full min-w-0 items-center gap-2.5 px-1 text-xs text-muted md:order-none md:w-auto md:flex-1">
          <span className="w-11 shrink-0 text-right tabular-nums">{msToClock(t)}</span>
          <input type="range" min={0} max={r.duration} step={1000} value={t} aria-label="Replay position" aria-describedby="replay-note"
            className="h-6 min-w-0 flex-1 accent-accent"
            onChange={(e) => setDrag(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
          <span className="w-11 shrink-0 tabular-nums">{msToClock(r.duration)}</span>
        </div>
        <div className="ml-auto flex shrink-0" role="group" aria-label="Replay speed">
          {(r.duration > 20 * 60_000 ? LONG : SHORT).map((s) => (
            <button key={s} onClick={() => run('speed', s)} aria-pressed={r.speed === s}
              className={clsx('h-11 min-w-9 rounded-full px-1.5 text-xs font-medium tabular-nums', r.speed === s ? 'pill-on' : 'text-muted hover:text-ink')}>{s}x</button>
          ))}
        </div>
      </div>
      <p id="replay-note" className={clsx('mt-1 text-center text-[11px] text-muted', !error && 'max-md:sr-only')}>
        <span className="rounded-full bg-surface/90 px-2.5 py-0.5 shadow-sm">{error ?? (r.kind === 'scripted' ? 'Scripted game, paper trades' : 'Real game, paper positions')}</span>
      </p>
    </div>
  )
}
