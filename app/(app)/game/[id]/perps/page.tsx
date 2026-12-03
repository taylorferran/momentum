import type { Metadata } from 'next'
import { PerpsScreen } from '@/components/perps/PerpsScreen'

export const metadata: Metadata = { title: 'Perps' }

export default function Page() {
  return <PerpsScreen />
}
