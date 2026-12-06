import type { Metadata } from 'next'
import { Landing } from '@/components/landing/Landing'

export const metadata: Metadata = {
  title: { absolute: 'Momentum Markets: Trade the momentum' },
  description: 'A new kind of market. Don’t bet on the final score: trade every swing of an NFL or Premier League game, up or down in five minutes, or at up to 5x.',
}

/** The landing page: served at / on the site's own host (SITE_HOST), and at /landing everywhere. */
export default function Page() {
  return <Landing />
}
