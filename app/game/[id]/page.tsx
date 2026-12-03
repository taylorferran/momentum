import type { Metadata } from 'next'
import { GameOverview } from '@/components/GameView'

export const metadata: Metadata = { title: 'Game' }

export default function Page() {
  return <GameOverview />
}
