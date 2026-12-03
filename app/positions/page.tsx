import type { Metadata } from 'next'
import { PositionsPage } from '@/components/PositionsPage'

export const metadata: Metadata = { title: 'My positions' }

export default function Page() {
  return <PositionsPage />
}
