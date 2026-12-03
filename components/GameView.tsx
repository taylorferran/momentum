'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import type { UnifiedPosition } from '@/lib/model/types'
import { useLive } from '@/lib/client/live'
import { Loading } from './Games'
import { GameProvider, SAID, useGame } from './screens/data'
import { GameScreen } from './screens/GameScreen'
import { ExchangeProvider } from './trade/exchange'

/** One game: the overview, or (as the game's layout) whichever of its pages is open. */
export function GameView({ id, children }: { id: string; children?: React.ReactNode }) {
  const { state, link } = useLive()
  const game = state?.games[id]

  if (!state) return <Loading lost={link === 'lost'} />
  if (!game) {
    const loading = state.meta.sources.some((s) => s.state === 'loading')
    return (
      <div className="py-24 text-center">
        <p className="text-[17px] text-second">{loading ? 'Loading this game' : 'This game isn’t on the slate.'}</p>
        {!loading && <Link href="/" className="pill-accent mt-6 inline-flex h-12 items-center rounded-[14px] px-6 text-[15px] font-medium">See all games</Link>}
      </div>
    )
  }
  return (
    <GameProvider id={id}>
      <ExchangeProvider>
        {children ?? <GameOverview />}
      </ExchangeProvider>
    </GameProvider>
  )
}

/** The overview page of a game. */
export function GameOverview() {
  const { game } = useGame()
  return (
    <>
      <LockBanner key={game.id} />
      <GameScreen notice={<Missing />} />
    </>
  )
}

const POS_SOURCE: Record<string, string> = { 'pos-mentioned': 'Mentioned', 'pos-mentioned-other': 'Mentioned', 'pos-world': 'World', 'pos-jupiter': 'Polymarket' }

/** Position sources that can't be read, said out loud: an empty list would read as "no positions". */
function Missing() {
  const { state } = useGame()
  const missing = state.meta.sources.filter((s) => POS_SOURCE[s.id] && (s.state === 'off' || s.state === 'error'))
  if (!missing.length) return null
  return (
    <p className="mt-4 text-[13px] text-muted">
      {[...new Map(missing.map((s) => [POS_SOURCE[s.id], s])).values()].map((s) => s.state === 'off'
        ? `${POS_SOURCE[s.id]} positions are not connected. `
        : `${POS_SOURCE[s.id]} isn’t answering right now, so this may be out of date. `)}
    </p>
  )
}

/** "Blitz was just said": shown for a few seconds when a held word locks. */
function LockBanner() {
  const { words } = useGame()
  const seen = useRef<Map<string, boolean> | null>(null)
  const [show, setShow] = useState<{ label: string; sides: UnifiedPosition['side'][] } | null>(null)

  useEffect(() => {
    if (!words.length) return
    const now = new Map(words.map((w) => [w.m.id, w.said]))
    const before = seen.current
    seen.current = now
    if (!before) return
    const w = words.find((x) => x.said && before.get(x.m.id) === false && x.w && SAID.has(x.w.status))
    if (w && w.held.length) setShow({ label: w.name, sides: w.held })
  }, [words])

  useEffect(() => {
    if (!show) return
    const t = setTimeout(() => setShow(null), 5_000)
    return () => clearTimeout(t)
  }, [show])

  if (!show) return null
  return (
    <div role="status" className="puff fixed left-1/2 top-20 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 rounded-[20px] px-5 py-4 animate-drop">
      <p className="text-[13px] font-medium text-up">Just said</p>
      <p className="text-[22px] font-medium tracking-tight">“{show.label}”</p>
      <p className="text-[15px] text-muted">{show.sides.includes('yes') ? 'You’re on Yes' : 'You’re on No'}</p>
    </div>
  )
}
