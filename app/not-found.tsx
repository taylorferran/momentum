import { HOME } from '@/lib/site'
import Link from 'next/link'

export default function NotFound() {
  return (
    <div className="px-4 py-32 text-center">
      <h1 className="text-[24px] font-medium tracking-tight">That page isn’t here</h1>
      <Link href={HOME} className="pill-accent mt-6 inline-flex h-12 items-center rounded-[14px] px-6 text-[15px] font-medium">See today’s games</Link>
    </div>
  )
}
