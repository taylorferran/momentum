'use client'

import clsx from 'clsx'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Wordmark } from '../brand'
import { APP_URL } from '@/lib/site'

// The landing page: a few words, the two balls in 3D, then one worked example
// per product, each a small card from the app that plays its trade out when it
// scrolls into view. The figures are examples and the cards say so.

// ---- Playing an example ---------------------------------------------------

/**
 * Steps through an example while its screen faces the viewer: `step` is which
 * beat we're on, `p` how far through it (0 to 1). It starts over each time the
 * screen arrives, and loops. With reduced motion it shows the last beat.
 */
function usePlay(ms: readonly number[], active: boolean) {
  const [state, setState] = useState({ step: 0, p: 0 })
  useEffect(() => {
    if (!active) { setState({ step: 0, p: 0 }); return }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { setState({ step: ms.length - 1, p: 1 }); return }
    const total = ms.reduce((a, b) => a + b, 0)
    const t0 = performance.now()
    let raf = 0
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      let e = (now - t0) % total, step = 0
      while (step < ms.length - 1 && e >= ms[step]!) e -= ms[step++]!
      setState((s) => {
        const p = Math.min(1, e / ms[step]!)
        return s.step === step && Math.abs(s.p - p) < 0.01 ? s : { step, p }
      })
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [ms, active])
  return state
}

/** A layer of a screen lifted toward the viewer, for depth. */
const lift = (z: number) => ({ transform: `translateZ(${z}px)` })

/** One screen in the cover flow: one fixed size for all five (`stage-card` in globals.css). */
function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="stage-card puff flex flex-col rounded-[26px] p-5 [transform-style:preserve-3d] md:p-6">
      <div className="flex items-center justify-between">
        <p className="text-[15px] font-semibold">{title}</p>
      </div>
      {children}
    </div>
  )
}

const money = (n: number, sign = false) => `${sign && n > 0 ? '+' : n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`

/** A small price line: the points so far, a dashed reference, and a dot at the end. */
function Spark({ pts, upto, lo, hi, refs }: { pts: readonly number[]; upto: number; lo: number; hi: number; refs: readonly { v: number; tone: 'muted' | 'down' }[] }) {
  const W = 360, H = 120
  const n = Math.max(1, Math.round(upto * (pts.length - 1)))
  const x = (i: number) => (i / (pts.length - 1)) * W
  const y = (v: number) => H - ((v - lo) / (hi - lo)) * H
  const d = pts.slice(0, n + 1).map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('')
  const end = pts[n]!
  return (
    <svg viewBox={`-6 -6 ${W + 12} ${H + 12}`} className="mt-4 w-full overflow-visible" aria-hidden>
      {refs.map((r) => <line key={r.v} x1={0} x2={W} y1={y(r.v)} y2={y(r.v)} strokeDasharray="5 5" strokeWidth={1.5} style={{ stroke: r.tone === 'down' ? 'var(--color-down)' : 'var(--color-faint)' }} />)}
      <path d={d} fill="none" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: 'var(--color-accent)' }} />
      <circle cx={x(n)} cy={y(end)} r={5} style={{ fill: 'var(--color-accent)' }} />
    </svg>
  )
}

const at = (pts: readonly number[], p: number) => {
  const f = p * (pts.length - 1), i = Math.floor(f)
  const a = pts[Math.min(i, pts.length - 1)]!, b = pts[Math.min(i + 1, pts.length - 1)]!
  return a + (b - a) * (f - i)
}

// ---- The five examples ----------------------------------------------------

const INDEX_MS = [450, 700, 2600] as const
function IndexDemo({ active }: { active: boolean }) {
  const { step } = usePlay(INDEX_MS, active)
  const rows = [['world', 'World', 61], ['kalshi', 'Kalshi', 62], ['polymarket', 'Polymarket', 63]] as const
  return (
    <>
      <Card title="Bills to win">
        <ul className="mt-4 space-y-2 [transform-style:preserve-3d]">
          {rows.map(([id, name, c], i) => {
            const mid = i === 1
            return (
              <li key={id} style={lift(step >= 1 && mid ? 36 : 12 + i * 4)}
                className={clsx('flex items-center justify-between rounded-[14px] px-4 py-3 transition-all duration-300',
                  step >= 1 && mid ? 'bg-accent/10 ring-1 ring-accent' : 'bg-tint/[0.04]', step >= 1 && !mid && 'opacity-40')}>
                <span className="flex items-center gap-2.5 text-[15px] font-medium">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`/venues/${id}.png`} alt="" width={22} height={22} className="size-[22px] rounded-[6px]" />{name}
                </span>
                <span className="text-[17px] font-semibold tabular-nums">{c}¢</span>
              </li>
            )
          })}
        </ul>
        <div style={lift(60)} className={clsx('mt-auto flex items-center justify-between rounded-[16px] bg-accent px-4 py-3.5 text-on-accent transition-all duration-300', step >= 2 ? 'opacity-100' : 'translate-y-2 opacity-0')}>
          <span className="text-[15px] font-semibold">Index: the middle one</span>
          <span className="text-[24px] font-semibold tabular-nums">62¢</span>
        </div>
      </Card>
    </>
  )
}

const SWING_PTS = [62.0, 61.6, 62.3, 61.1, 61.8, 63.0, 62.6, 64.1, 63.7, 65.0, 65.4] as const
const SWING_MS = [250, 1500, 2600] as const
function SwingDemo({ active }: { active: boolean }) {
  const { step, p } = usePlay(SWING_MS, active)
  const prog = step === 0 ? 0 : step === 1 ? p : 1
  const live = at(SWING_PTS, prog)
  const left = Math.round(300 * (1 - prog))
  return (
    <>
      <Card title="Bills win chance · 5 minute window">
        <div className="mt-4 grid grid-cols-3 gap-2" style={lift(24)}>
          <Fig label="Price to beat">62.0%</Fig>
          <Fig label="Live" tone={live >= 62 ? 'up' : 'down'}>{live.toFixed(1)}%</Fig>
          <Fig label="Ends in">{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</Fig>
        </div>
        <Spark pts={SWING_PTS} upto={prog} lo={60.5} hi={66} refs={[{ v: 62, tone: 'muted' }]} />
        <div className="mt-4 grid grid-cols-2 gap-2" style={lift(40)}>
          <span className="pill-yes flex h-12 items-center justify-center rounded-[14px] text-[15px] font-semibold ring-2 ring-ink/80">▲ Up 55¢ · $10</span>
          <span className="pill flex h-12 items-center justify-center rounded-[14px] text-[15px] font-semibold text-muted">▼ Down 45¢</span>
        </div>
        <Result show={step === 2} style={lift(70)}>Up wins: you get <b className="text-up">$18.18</b></Result>
      </Card>
    </>
  )
}

const PERPS_PTS = [62, 61.4, 62.8, 63.5, 63.0, 64.6, 66.2, 65.5, 67.4, 68.9, 70] as const
const PERPS_MS = [250, 1500, 2600] as const
const CONTRACTS = 500 / 0.62
function PerpsDemo({ active }: { active: boolean }) {
  const { step, p } = usePlay(PERPS_MS, active)
  const prog = step === 0 ? 0 : step === 1 ? p : 1
  const mark = at(PERPS_PTS, prog)
  const pnl = CONTRACTS * (mark - 62) / 100
  return (
    <>
      <Card title="Bills to win · Perps">
        <div className="mt-4 flex items-center gap-2" style={lift(24)}>
          <span className="rounded-full bg-up/15 px-3 py-1 text-[13px] font-semibold text-up">Long</span>
          <span className="rounded-full bg-tint/[0.06] px-3 py-1 text-[13px] font-semibold">5x</span>
          <span className="rounded-full bg-tint/[0.06] px-3 py-1 text-[13px] font-semibold">$100</span>
          <span className="ml-auto text-[13px] text-muted">at 62¢</span>
        </div>
        <div className="mt-4 flex items-end justify-between" style={lift(48)}>
          <div>
            <p className="text-[13px] text-muted">Profit</p>
            <p className={clsx('text-[40px] font-semibold leading-none tracking-[-0.03em] tabular-nums', pnl > 0.004 ? 'text-up' : pnl < -0.004 ? 'text-down' : 'text-ink')}>{money(pnl, true)}</p>
          </div>
          <div className="text-right">
            <p className="text-[13px] text-muted">Mark</p>
            <p className="text-[22px] font-semibold tabular-nums">{mark.toFixed(1)}¢</p>
          </div>
        </div>
        <Spark pts={PERPS_PTS} upto={prog} lo={49} hi={72} refs={[{ v: 62, tone: 'muted' }, { v: 51, tone: 'down' }]} />
        <p className="mt-1 flex justify-between text-[12px] text-muted"><span>Entry 62¢</span><span className="text-down">Liquidation 51¢</span></p>
        <Result show={step === 2} style={lift(70)}>8¢ on the price, <b className="text-up">+64%</b> on your $100</Result>
      </Card>
    </>
  )
}

const PLAY_MS = [350, 450, 600, 2600] as const
function PlayDemo({ active }: { active: boolean }) {
  const { step } = usePlay(PLAY_MS, active)
  const fired = step >= 3
  return (
    <>
      <Card title="Bills to win · Long 5x from 62¢">
        <div style={lift(40)} className={clsx('mt-4 rounded-[16px] p-4 transition-colors duration-300', fired ? 'bg-accent text-on-accent' : 'bg-tint/[0.05]')}>
          <p className={clsx('text-[12px] font-semibold', fired ? 'text-on-accent/70' : 'text-muted')}>{fired ? 'Fired' : 'Armed'}</p>
          <p className="mt-1 text-[17px] font-semibold leading-snug">If the Bills score a touchdown, close my long</p>
        </div>
        <ul className="mt-4 space-y-2" style={lift(16)}>
          <Play show={step >= 1} clock="Q3 4:12">Pass complete, 14 yards to the 6</Play>
          <Play show={step >= 2} clock="Q3 3:31" hot>Touchdown, Bills</Play>
        </ul>
        <Result show={fired} style={lift(70)}>Closed at 74¢: <b className="text-up">+$96.77</b>, while you were watching</Result>
      </Card>
    </>
  )
}

const LOCK_MS = [550, 600, 3000] as const
function LockDemo({ active }: { active: boolean }) {
  const { step } = usePlay(LOCK_MS, active)
  return (
    <>
      <Card title="Your bet on World">
        <div className="mt-4 flex items-center justify-between rounded-[16px] bg-tint/[0.05] p-4" style={lift(20)}>
          <div>
            <p className="text-[16px] font-semibold">140 Bills Yes</p>
            <p className="text-[13px] text-muted">Bought at 38¢ ($53.20)</p>
          </div>
          <div className="text-right">
            <p className="text-[13px] text-muted">Now</p>
            <p className="text-[22px] font-semibold tabular-nums">70¢</p>
          </div>
        </div>
        <div style={lift(44)} className={clsx('mt-3 flex h-12 items-center justify-center rounded-[14px] text-[15px] font-semibold transition-all duration-300', step >= 1 ? 'pill-accent' : 'pill text-second')}>
          {step >= 1 ? 'Shorted 140 here at 70¢' : 'Short 140 here at 70¢'}
        </div>
        <div className={clsx('mt-auto grid grid-cols-2 gap-2 pt-3 transition-all duration-300 [transform-style:preserve-3d]', step >= 2 ? 'opacity-100' : 'translate-y-2 opacity-0')}>
          <Outcome title="Bills win" world={86.8} here={-42} z={64} />
          <Outcome title="Bills lose" world={-53.2} here={98} z={84} />
        </div>
      </Card>
    </>
  )
}

function Outcome({ title, world, here, z }: { title: string; world: number; here: number; z: number }) {
  return (
    <div style={lift(z)} className="rounded-[16px] bg-raised p-3.5 ring-1 ring-tint/10">
      <p className="text-[13px] font-medium text-muted">{title}</p>
      <p className="mt-2 flex justify-between text-[13px] tabular-nums"><span className="text-muted">World</span><span className={world > 0 ? 'text-up' : 'text-down'}>{money(world, true)}</span></p>
      <p className="flex justify-between text-[13px] tabular-nums"><span className="text-muted">Here</span><span className={here > 0 ? 'text-up' : 'text-down'}>{money(here, true)}</span></p>
      <p className="mt-2 border-t border-line pt-2 text-[20px] font-semibold tabular-nums text-up">{money(world + here, true)}</p>
    </div>
  )
}

function Fig({ label, tone, children }: { label: string; tone?: 'up' | 'down'; children: ReactNode }) {
  return (
    <div className="rounded-[14px] bg-tint/[0.04] px-3 py-2.5">
      <p className="text-[11px] text-muted">{label}</p>
      <p className={clsx('mt-0.5 text-[18px] font-semibold tabular-nums', tone === 'up' ? 'text-up' : tone === 'down' ? 'text-down' : 'text-ink')}>{children}</p>
    </div>
  )
}

function Play({ show, clock, hot, children }: { show: boolean; clock: string; hot?: boolean; children: ReactNode }) {
  return (
    <li className={clsx('flex items-center gap-3 rounded-[14px] px-3.5 py-3 text-[15px] transition-all duration-300', show ? 'opacity-100' : 'translate-y-2 opacity-0',
      hot ? 'bg-accent/10 font-semibold text-accent ring-1 ring-accent/60' : 'bg-tint/[0.04] text-second')}>
      <span className="w-16 shrink-0 text-[12px] tabular-nums text-muted">{clock}</span>{children}
    </li>
  )
}

function Result({ show, style, children }: { show: boolean; style?: React.CSSProperties; children: ReactNode }) {
  return (
    <div style={style} className={clsx('mt-auto rounded-[14px] bg-raised px-4 py-3 text-center text-[15px] text-second ring-1 ring-tint/10 transition-all duration-300', show ? 'opacity-100' : 'translate-y-2 opacity-0')}>
      {children}
    </div>
  )
}

// ---- The page ---------------------------------------------------------------

const STOPS = [
  { id: 'index', kicker: 'The index', title: 'Three venues. One price.', Demo: IndexDemo },
  { id: 'swing', kicker: 'Swing', title: 'Up or down in five minutes.', Demo: SwingDemo },
  { id: 'perps', kicker: 'Perps', title: 'Ride it at up to 5x.', Demo: PerpsDemo },
  { id: 'play', kicker: 'On a play', title: 'Orders that fire when they score.', Demo: PlayDemo },
  { id: 'lock', kicker: 'Lock profit', title: 'Bank a bet you hold anywhere.', Demo: LockDemo },
] as const

/** Scroll per screen, in viewport heights. The flow moves in the middle 40% of it and holds the rest. */
const STEP = 0.65
const N = STOPS.length

/** Where screen `d` places from the centre sits in the cover flow (d is fractional while it moves). */
function place(d: number, w: number) {
  const a = Math.abs(d), sgn = Math.sign(d), near = Math.min(a, 1), far = Math.max(a - 1, 0)
  const x = sgn * (near * w * 0.6 + far * w * 0.26)
  const z = -(near * 220 + far * 90)
  const ry = -sgn * near * 52
  return { transform: `translate(-50%, -50%) translate3d(${x.toFixed(1)}px, 0, ${z.toFixed(1)}px) rotateY(${ry.toFixed(2)}deg)`, opacity: a < 0.02 ? 1 : Math.max(0, 1 - near * 0.45 - far * 0.35), z: 100 - Math.round(a * 10) }
}

/**
 * The five screens in a cover flow, pinned while the page scrolls: the one
 * you're on sits flat and large in the middle, the rest stand either side
 * turned toward it. Each scroll step brings the next one in from the right,
 * and it plays its example the moment it lands.
 */
function Stage() {
  const stage = useRef<HTMLElement>(null)
  const sizer = useRef<HTMLDivElement>(null)
  const faces = useRef<(HTMLDivElement | null)[]>([])
  const [active, setActive] = useState(0)

  useEffect(() => {
    const el = stage.current, sz = sizer.current
    if (!el || !sz) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    let raf = 0, w = 0, shown = -1
    const measure = () => { w = sz.getBoundingClientRect().width }
    const frame = () => {
      raf = 0
      const raw = Math.min(N - 1, Math.max(0, -el.getBoundingClientRect().top / (window.innerHeight * STEP)))
      const i = Math.min(N - 1, Math.floor(raw)), f = raw - i
      const turn = f < 0.3 ? 0 : f > 0.7 ? 1 : ((u) => u * u * (3 - 2 * u))((f - 0.3) / 0.4)
      const at = reduced ? Math.round(raw) : i + turn
      faces.current.forEach((face, k) => {
        if (!face) return
        const p = place(k - at, w)
        face.style.transform = p.transform
        face.style.opacity = p.opacity.toFixed(3)
        face.style.zIndex = String(p.z)
      })
      const now = Math.round(at)
      if (now !== shown) { shown = now; setActive(now) }
    }
    const later = () => { if (!raf) raf = requestAnimationFrame(frame) }
    const onResize = () => { measure(); later() }
    measure()
    frame()
    window.addEventListener('scroll', later, { passive: true })
    window.addEventListener('resize', onResize)
    return () => { cancelAnimationFrame(raf); window.removeEventListener('scroll', later); window.removeEventListener('resize', onResize) }
  }, [])

  const go = (k: number) => {
    const el = stage.current
    if (el) window.scrollTo({ top: el.offsetTop + k * window.innerHeight * STEP, behavior: 'smooth' })
  }

  return (
    <section ref={stage} id="how" aria-label="Trade the momentum" className="relative" style={{ height: `${100 + (N - 1) * STEP * 100 + 25}svh` }}>
      <div className="sticky top-0 flex h-svh flex-col pt-20 md:pt-24">
        <div className="@container mx-auto w-full max-w-[880px] text-center">
          <h1 className="whitespace-nowrap font-display text-[length:clamp(40px,11.4cqi,112px)] font-extrabold uppercase leading-[0.9]">
            Trade the <span className="momentum-word">momentum</span>
          </h1>
          <p className="mt-3 text-[16px] font-medium leading-snug text-ink md:text-[20px]">
            Don’t just bet who wins. <span className="text-muted">Trade every swing of the game, live.</span>
          </p>
        </div>

        <div className="@container relative mx-auto mt-5 h-[30px] w-full max-w-[760px] text-center md:mt-7 md:h-[40px]">
          {STOPS.map((s, k) => (
            <div key={s.id} aria-hidden={k !== active}
              className={clsx('absolute inset-x-0 top-0 transition-all duration-300', k === active ? 'opacity-100' : 'pointer-events-none translate-y-2 opacity-0')}>
              {/* The longest title is 13.67em in Big Shoulders 700, so 7cqi keeps every one on a line. */}
              <h2 className="whitespace-nowrap font-display text-[length:clamp(18px,7cqi,40px)] font-bold uppercase leading-none tracking-[0.01em]">{s.title}</h2>
            </div>
          ))}
        </div>

        <div className="relative min-h-0 flex-1 [perspective:1600px]">
          <div ref={sizer} aria-hidden className="stage-card invisible absolute" />
          <div className="absolute left-1/2 top-1/2 [transform-style:preserve-3d]">
            {STOPS.map(({ id, kicker, Demo }, k) => (
              <div key={id} ref={(el) => { faces.current[k] = el }} aria-hidden={k !== active}
                onClick={k === active ? undefined : () => go(k)} title={k === active ? undefined : kicker}
                className={clsx('absolute left-0 top-0 transition-[transform,opacity] duration-150 ease-out [transform-style:preserve-3d]', k !== active && 'cursor-pointer')}>
                <div className={clsx(k !== active && 'pointer-events-none')}><Demo active={k === active} /></div>
              </div>
            ))}
          </div>
        </div>

        <div role="group" aria-label="Examples" className="flex justify-center gap-2 pb-2 pt-2 md:pb-4">
          {STOPS.map((s, k) => (
            <button key={s.id} onClick={() => go(k)} aria-label={s.kicker} aria-current={k === active ? 'step' : undefined}
              className="flex h-8 items-center px-0.5">
              <span className={clsx('block h-1.5 rounded-full transition-all duration-300', k === active ? 'w-8 bg-accent' : 'w-3 bg-faint hover:bg-muted')} />
            </button>
          ))}
        </div>
        <ScrollCue />
      </div>
    </section>
  )
}

/** "Scroll", with an arrow that nudges down; gone once the page moves. */
function ScrollCue() {
  const [gone, setGone] = useState(false)
  useEffect(() => {
    const on = () => setGone(window.scrollY > 40)
    on()
    window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  return (
    <span aria-hidden
      className={clsx('pointer-events-none absolute bottom-5 right-5 flex flex-col items-center gap-1.5 text-[12px] font-semibold uppercase tracking-[0.18em] text-muted transition-opacity duration-300 md:bottom-8 md:right-8', gone && 'opacity-0')}>
      Scroll
      <svg viewBox="0 0 24 24" className="size-5 animate-nudge" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 4v15M6 13l6 6 6-6" /></svg>
    </span>
  )
}

export function Landing() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ready, setReady] = useState(false)

  // Always open at the top: a reload shouldn't drop you mid-way through the examples.
  useEffect(() => {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
    if (!window.location.hash) window.scrollTo(0, 0)
    return () => { if ('scrollRestoration' in history) history.scrollRestoration = 'auto' }
  }, [])

  useEffect(() => {
    const c = canvas.current
    if (!c) return
    let stage: { stop: () => void } | null = null
    let gone = false
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    import('./balls').then(({ start }) => {
      if (gone) return
      try { stage = start(c, { reduced }); setReady(true) } catch { /* no WebGL: the page reads fine without it */ }
    }).catch(() => undefined)
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) e.target.setAttribute('data-in', '') }), { threshold: 0.3 })
    document.querySelectorAll('.reveal').forEach((el) => io.observe(el))
    return () => { gone = true; stage?.stop(); io.disconnect() }
  }, [])

  return (
    <div className="overflow-x-clip">
      <header className="fixed inset-x-0 top-0 z-30 border-b border-line/60 bg-page/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-[1280px] items-center justify-between px-5 md:px-8">
          <a href="#top" aria-label="Momentum, back to the top"><Wordmark /></a>
          <a href={APP_URL} className="pill-accent flex h-10 items-center rounded-full px-5 text-[14px] font-semibold">Open app</a>
        </div>
      </header>

      <main id="top" className="mx-auto max-w-[1280px] px-5 md:px-8">
        <Stage />

        <section className="grid min-h-[90svh] items-center gap-6 py-20 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
          <div className="reveal @container order-2 md:order-1">
            <h2 className="whitespace-nowrap font-display text-[length:clamp(40px,11.4cqi,120px)] font-extrabold uppercase leading-[0.9]">
              Trade the <span className="momentum-word">momentum</span>
            </h2>
            <p className="mt-5 max-w-lg text-[18px] leading-relaxed text-second md:text-[20px]">Every NFL and Premier League game, priced by World, Polymarket and Kalshi.</p>
            <ul className="mt-6 flex flex-wrap gap-2 text-[13px] font-medium text-second">
              {['Up or Down every 5 min', 'Long or short at 5x', 'NFL and Premier League'].map((t) => (
                <li key={t} className="rounded-full bg-tint/[0.05] px-3 py-1.5 ring-1 ring-tint/10">{t}</li>
              ))}
            </ul>
            <a href={APP_URL} className="pill-accent mt-8 flex h-14 w-fit items-center rounded-full px-9 text-[17px] font-semibold">Open the app</a>
          </div>
          <canvas ref={canvas} aria-hidden className={clsx('order-1 h-[260px] w-full transition-opacity duration-1000 md:order-2 md:h-[520px]', ready ? 'opacity-100' : 'opacity-0')} />
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-[1280px] items-center justify-between px-5 py-8 md:px-8">
          <Wordmark size={22} />
          <a href={APP_URL} className="text-[14px] font-medium text-muted hover:text-ink">Open the app</a>
        </div>
      </footer>
    </div>
  )
}
