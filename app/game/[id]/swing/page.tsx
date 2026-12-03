import type { Metadata } from 'next'
import { SwingScreen } from '@/components/swing/SwingScreen'

export const metadata: Metadata = { title: 'Swing' }

export default function Page() {
  return <SwingScreen />
}
