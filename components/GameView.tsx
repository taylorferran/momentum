'use client'

import { HOME } from '@/lib/site'
import Link from 'next/link'
import { useLive } from '@/lib/client/live'
import { Loading } from './Games'
import { GameProvider, useGame } from './screens/data'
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
        {!loading && <Link href={HOME} className="pill-accent mt-6 inline-flex h-12 items-center rounded-[14px] px-6 text-[15px] font-medium">See all games</Link>}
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
  return <GameScreen notice={<Missing />} />
}

const POS_SOURCE: Record<string, string> = { 'pos-world': 'World', 'pos-jupiter': 'Polymarket' }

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
