'use client'

// /demo-market: an NFL game anyone can start, make either team score, and end, to try
// Swing, Perps, event triggers and settlement on devnet with no real game on
// (lib/server/demo.ts). The bot owns the game; the buttons go through /api/demo.
// Only the venues' prices are made up; the Feed, Swing and Perps are the real programs.

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { useLive } from '@/lib/client/live'
import type { Game } from '@/lib/model/types'

interface Props { quarterMin: number; halfMin: number }

type Action = { action: 'start' | 'end' | 'new' } | { action: 'score'; side: 'home' | 'away' }

const btn = 'inline-flex h-12 items-center justify-center rounded-[14px] px-6 text-[15px] font-medium disabled:opacity-40'

/** The demo game to show: the one still to play or playing, else the latest. */
function pickDemo(games: Record<string, Game>): Game | undefined {
  const all = Object.values(games).filter((g) => g.demo)
  return all.find((g) => g.status !== 'final') ?? all.sort((a, b) => b.startsAt.localeCompare(a.startsAt))[0]
}

export function DemoMarket({ quarterMin, halfMin }: Props) {
  const { state } = useLive()
  const g = useMemo(() => (state ? pickDemo(state.games) : undefined), [state])
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)

  const send = async (a: Action, done: string) => {
    setBusy(true)
    setNote(null)
    try {
      const r = await fetch('/api/demo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a) })
      const out = (await r.json().catch(() => ({}))) as { error?: string }
      setNote(r.ok ? { text: done, bad: false } : { text: out.error ?? 'That didn’t work', bad: true })
    } catch {
      setNote({ text: 'Couldn’t reach the server', bad: true })
    } finally {
      setBusy(false)
    }
  }

  const status = !g ? '-' : g.status === 'scheduled' ? 'Not started' : g.status === 'final' ? 'Final' : `${g.score?.period ?? ''} ${g.score?.clock ?? ''}`.trim()
  const href = (tab: string) => (g ? `/game/${g.id}${tab}` : '#')
  const chance = g?.homeWin != null && g.status === 'live' ? Math.round(g.homeWin * 100) : null

  return (
    <div className="pt-8">
      <h1 className="text-4xl font-medium tracking-tight md:text-6xl">Demo market</h1>
      <p className="mt-2 max-w-xl text-[17px] text-muted">
        An NFL game you control. Start it, make either team score and end it, then watch Swing, Perps and triggers react exactly as they would in a live game, on the real programs with test dollars. Only the venues&apos; prices are made up.
      </p>

      <div className="puff mt-6 max-w-xl rounded-[20px] p-6">
        <div className="flex items-baseline justify-between gap-4">
          <div className="text-[22px] font-medium">{g ? `${g.away.name} at ${g.home.name}` : 'No demo game'}</div>
          <div className="text-[15px] text-muted tabular-nums">{status}</div>
        </div>
        <div className="mt-4 flex items-end gap-10 tabular-nums">
          <div>
            <div className="text-5xl font-medium">{g?.score ? g.score.away : '-'}</div>
            <div className="mt-1 text-sm text-muted">{g?.away.short ?? '-'}</div>
          </div>
          <div>
            <div className="text-5xl font-medium">{g?.score ? g.score.home : '-'}</div>
            <div className="mt-1 text-sm text-muted">{g?.home.short ?? '-'}</div>
          </div>
          <div className="ml-auto text-right">
            <div className="text-5xl font-medium">{chance ?? '-'}</div>
            <div className="mt-1 text-sm text-muted">{g ? `${g.home.short} win chance` : 'Win chance'}</div>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-2 gap-3">
          {!g ? (
            <div className="col-span-2 text-[15px] text-muted">The demo needs the market maker running with <code>BOT_GAMES</code> including <code>demo</code>.</div>
          ) : g.status === 'scheduled' ? (
            <button disabled={busy} onClick={() => void send({ action: 'start' }, 'Kicked off. Swing’s first window opens at the next 5-minute mark.')} className={`pill-accent col-span-2 ${btn}`}>Start the game</button>
          ) : g.status === 'live' ? (
            <>
              <button disabled={busy} onClick={() => void send({ action: 'score', side: 'away' }, `${g.away.short} touchdown. The bot is putting it on chain.`)} className={`pill ${btn}`}>{g.away.short} score</button>
              <button disabled={busy} onClick={() => void send({ action: 'score', side: 'home' }, `${g.home.short} touchdown. The bot is putting it on chain.`)} className={`pill ${btn}`}>{g.home.short} score</button>
              <button disabled={busy} onClick={() => void send({ action: 'end' }, 'Full time. Every position settles in a few seconds.')} className={`pill col-span-2 ${btn}`}>End the game</button>
            </>
          ) : (
            <button disabled={busy} title="The next game is set up on its own a minute after this one ends" onClick={() => void send({ action: 'new' }, 'A new game is being set up. Its markets open in a few seconds, and Swing at the next 5-minute mark.')} className={`pill-accent col-span-2 ${btn}`}>New game</button>
          )}
        </div>
        <div className={`mt-3 min-h-[2lh] text-[14px] ${note?.bad ? 'text-down' : 'text-muted'}`}>{note?.text ?? ''}</div>

        <div className="mt-2 flex flex-wrap gap-3 border-t border-line pt-5">
          <Link href={href('/swing')} className={`pill-accent ${btn} ${g ? '' : 'pointer-events-none opacity-40'}`}>Swing</Link>
          <Link href={href('/perps')} className={`pill ${btn} ${g ? '' : 'pointer-events-none opacity-40'}`}>Perps</Link>
          <Link href={href('')} className={`pill ${btn} ${g ? '' : 'pointer-events-none opacity-40'}`}>Game</Link>
        </div>
      </div>

      <div className="mt-8 max-w-xl text-[15px] text-second">
        <div className="text-[17px] font-medium text-ink">Try it</div>
        <ol className="mt-2 list-decimal space-y-1.5 pl-5">
          <li>Get test dollars from Deposit in the top bar. Perps trade before kickoff.</li>
          <li>Start the game. Four {quarterMin}-minute quarters and a {halfMin}-minute half-time; the line moves every few seconds and the game scores now and then on its own.</li>
          <li>On Swing, back a team for the current 5-minute window, then make them score.</li>
          <li>On Perps, arm &quot;if they score, go long&quot;, then press their Score button: it fills at the price from before the touchdown, while the venues jump a few seconds later.</li>
          <li>End the game: the Feed settles and every Perps position pays 0 or $1 a contract.</li>
        </ol>
        <p className="mt-3 text-muted">Open this page beside Swing or Perps to press Score while you watch the trade.</p>
      </div>
    </div>
  )
}
