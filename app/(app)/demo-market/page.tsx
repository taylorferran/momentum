import type { Metadata } from 'next'
import { HALF_MS, QUARTER_MS } from '@/lib/server/demo'
import { DemoMarket } from '@/components/DemoMarket'

export const metadata: Metadata = { title: 'Demo market' }

export default function Page() {
  return <DemoMarket quarterMin={QUARTER_MS / 60_000} halfMin={HALF_MS / 60_000} />
}
