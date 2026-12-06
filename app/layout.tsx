import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import './globals.css'

// Archivo for everything you read (it has tabular figures, so prices line up);
// Big Shoulders, a condensed stadium-signage face, for headlines and the wordmark
// only (its figures are proportional, so never for numbers).
const archivo = localFont({
  src: './fonts/Archivo-latin.woff2',
  weight: '100 900', display: 'swap', variable: '--font-archivo',
  declarations: [{ prop: 'font-stretch', value: '62% 125%' }],
})
const shoulders = localFont({
  src: './fonts/BigShoulders-latin.woff2',
  weight: '100 900', display: 'swap', variable: '--font-shoulders',
})

export const metadata: Metadata = {
  title: { default: 'Momentum Markets: Trade the momentum', template: '%s | Momentum Markets' },
  description: 'A new kind of market: trade the momentum of an NFL or Premier League game, not the final score. Five-minute Up or Down and perps up to 5x on a team’s win chance, on Solana.',
  // A test build. Keep it out of search.
  robots: { index: false, follow: false },
}

export const viewport: Viewport = { themeColor: '#0A0A0A', width: 'device-width', initialScale: 1, viewportFit: 'cover' }

/** The shell both sites share: the font, the colours, nothing else. The app adds its nav and live stream in `(app)/layout.tsx`; the landing page in `(site)` loads neither. */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${shoulders.variable}`}>
      <body className="min-h-dvh bg-page font-sans">{children}</body>
    </html>
  )
}
