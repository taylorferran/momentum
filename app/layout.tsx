import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import './globals.css'
import { LiveProvider } from '@/lib/client/live'
import { BottomNav, TopBar } from '@/components/Nav'
import { Alerts } from '@/components/Alerts'
import { ReplayBar } from '@/components/ReplayBar'

const inter = localFont({
  src: './fonts/Inter-latin.woff2',
  weight: '400 700', display: 'swap', variable: '--font-inter',
})

export const metadata: Metadata = {
  title: { default: 'Gameday', template: '%s | Gameday' },
  description: 'Five-minute Up or Down and perps up to 5x on a team’s win chance, priced by World, Polymarket and Kalshi together. NFL and soccer, on Solana devnet.',
  // A test build. Keep it out of search.
  robots: { index: false, follow: false },
}

export const viewport: Viewport = { themeColor: '#F4F4F6', width: 'device-width', initialScale: 1, viewportFit: 'cover' }

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={inter.variable}>
      <body className="min-h-dvh bg-page font-sans">
        <LiveProvider>
          <TopBar />
          <main className="mx-auto w-full max-w-[1240px] px-4 pb-44 pt-4 md:px-8 md:pb-28 md:pt-8">{children}</main>
          <BottomNav />
          <ReplayBar />
          <Alerts />
        </LiveProvider>
      </body>
    </html>
  )
}
