// Momentum's mark and name. No hooks and no client state, so the landing page
// and the app both use it without pulling in anything else.

/** The mark (an M drawn as a price line whose second peak is higher) and the name. */
export function Wordmark({ size = 26 }: { size?: number }) {
  return (
    <span className="flex items-center gap-2">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/momentum-icon.svg" alt="" width={size} height={size} className="rounded-[8px]" />
      <span className="font-display text-[23px] font-extrabold uppercase leading-none tracking-[0.02em] text-ink">momentum</span>
    </span>
  )
}
