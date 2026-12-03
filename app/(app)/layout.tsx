import { LiveProvider } from '@/lib/client/live'
import { BottomNav, TopBar } from '@/components/Nav'
import { Alerts } from '@/components/Alerts'
import { ReplayBar } from '@/components/ReplayBar'

/** The trading app: the live stream, the nav, the replay bar and alerts. */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <LiveProvider>
      <TopBar />
      <main className="mx-auto w-full max-w-[1240px] px-4 pb-44 pt-4 md:px-8 md:pb-28 md:pt-8">{children}</main>
      <BottomNav />
      <ReplayBar />
      <Alerts />
    </LiveProvider>
  )
}
