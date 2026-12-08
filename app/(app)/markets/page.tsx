import type { Metadata } from 'next'
import { Games } from '@/components/Games'

export const metadata: Metadata = { title: 'Markets' }

/** The app's home: the market to trade now and every game. The landing page is `/`. */
export default function Page() {
  return <Games />
}
