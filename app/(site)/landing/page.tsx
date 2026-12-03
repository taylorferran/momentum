import type { Metadata } from 'next'
import { Landing } from '@/components/landing/Landing'

export const metadata: Metadata = {
  title: { absolute: 'Momentum: Trade the momentum' },
  description: 'Trade the swing of every NFL and Premier League game: up or down in five minutes, or perps up to 5x on a team’s win chance.',
}

/** The landing page: served at / on the site's own host (SITE_HOST), and at /landing everywhere. */
export default function Page() {
  return <Landing />
}
