'use client'

import clsx from 'clsx'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Wordmark } from '../brand'
import { APP_URL } from '@/lib/site'
import type { Tape } from './tape'

// The landing page for Momentum Markets, sold as a new kind of market: you
// trade the momentum of a game, not its final outcome. It opens on a game's
// win chance streaming across the whole screen, plays moving it, and asks the
// visitor to call the next five seconds: the product in one tap. Then the new
// market set against the outcome markets everyone knows, then Swing and
// Perps, the two ways to trade it, each a small screen from the app playing a
// worked example, then the extras, then where the price comes from. The hero's game is simulated;
// the examples' figures are worked examples.

// ---- Hooks ----------------------------------------------------------------

const reducedMotion = () => typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** True while the element is mostly on screen. */
function useInView(ref: RefObject<Element | null>, threshold = 0.35) {
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(([e]) => setSeen(!!e?.isIntersecting), { threshold })
    io.observe(el)
    return () => io.disconnect()
  }, [ref, threshold])
  return seen
}

/**
 * Steps through an example while it is on screen: `step` is which beat we're
 * on, `p` how far through it (0 to 1). It starts over each time it comes into
 * view, and loops. With reduced motion it shows the last beat.
 */
function usePlay(ms: readonly number[], active: boolean) {
  const [state, setState] = useState({ step: 0, p: 0 })
  useEffect(() => {
    if (!active) { setState({ step: 0, p: 0 }); return }
    if (reducedMotion()) { setState({ step: ms.length - 1, p: 1 }); return }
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

// ---- The hero: call the next five seconds ---------------------------------

const CALL_MS = 5000
type Side = 'up' | 'down'
type Round =
  | { at: 'idle' }
  | { at: 'live'; side: Side; start: number; ends: number }
  | { at: 'done'; side: Side; start: number; end: number; won: boolean }

const pct = (v: number) => `${(v * 100).toFixed(1)}%`

function Hero() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const tape = useRef<Tape | null>(null)
  const [ready, setReady] = useState(false)
  const [still, setStill] = useState(false)
  const [round, setRound] = useState<Round>({ at: 'idle' })
  const [live, setLive] = useState(0)
  const [score, setScore] = useState({ won: 0, of: 0 })

  useEffect(() => {
    const c = canvas.current
    if (!c) return
    const reduced = reducedMotion()
    setStill(reduced)
    let gone = false
    import('./tape').then(({ startTape }) => {
      if (gone) return
      try { tape.current = startTape(c, { reduced }); setReady(true) } catch { /* no canvas: the words still read */ }
    }).catch(() => undefined)
    return () => { gone = true; tape.current?.stop(); tape.current = null }
  }, [])

  // While a call runs: follow the price, and settle it when the five seconds are up.
  useEffect(() => {
    if (round.at !== 'live') return
    const id = setInterval(() => {
      const v = tape.current?.now() ?? round.start
      setLive(v)
      if (performance.now() >= round.ends) {
        const won = round.side === 'up' ? v > round.start : v < round.start
        setRound({ at: 'done', side: round.side, start: round.start, end: v, won })
        setScore((s) => ({ won: s.won + (won ? 1 : 0), of: s.of + 1 }))
      }
    }, 80)
    return () => clearInterval(id)
  }, [round])

  const call = (side: Side) => {
    const t = tape.current
    if (!t) return
    const start = t.now()
    t.call(start)
    setLive(start)
    setRound({ at: 'live', side, start, ends: performance.now() + CALL_MS })
  }
  const again = () => { tape.current?.call(null); setRound({ at: 'idle' }) }

  const left = round.at === 'live' ? Math.max(0, Math.ceil((round.ends - performance.now()) / 1000)) : 0
  const ahead = round.at === 'live' && (round.side === 'up' ? live > round.start : live < round.start)

  return (
    <section aria-label="Trade the momentum" className="relative flex h-svh min-h-[640px] flex-col pt-20 md:pt-24">
      <div className="@container mx-auto w-full max-w-[1280px] px-5 text-center md:px-8">
        <h1 className="whitespace-nowrap font-display text-[length:clamp(32px,11.4cqi,150px)] font-extrabold uppercase leading-[0.86]">
          Trade the <span className="momentum-word">momentum</span>
        </h1>
        <p className="mt-3 text-[16px] font-medium leading-snug text-ink md:mt-4 md:text-[21px]">
          Don’t bet on the final score. <span className="text-muted">Trade every swing of the game.</span>
        </p>
      </div>

      <div className="relative mt-4 min-h-0 flex-1 md:mt-6">
        <canvas ref={canvas} aria-hidden className={clsx('absolute inset-0 size-full transition-opacity duration-700', ready ? 'opacity-100' : 'opacity-0')} />
      </div>

      <div className="mx-auto flex w-full max-w-[1280px] flex-col items-center gap-3 px-5 pb-14 pt-4 md:flex-row md:justify-between md:gap-6 md:px-8 md:pb-12">
        <div aria-live="polite" className="min-h-[58px] text-center md:text-left">
          {still ? (
            <>
              <p className="font-display text-[30px] font-extrabold uppercase leading-none md:text-[38px]">Up or down?</p>
              <p className="mt-1.5 text-[15px] text-muted">Call a team’s win chance every five minutes, or ride it at 5x.</p>
            </>
          ) : round.at === 'idle' ? (
            <>
              <p className="font-display text-[30px] font-extrabold uppercase leading-none md:text-[38px]">Call the next five seconds</p>
              <p className="mt-1.5 text-[15px] text-muted">Higher or lower than now? {score.of > 0 && <span className="tabular-nums text-second">You’ve called {score.won} of {score.of}.</span>}</p>
            </>
          ) : round.at === 'live' ? (
            <>
              <p className={clsx('font-display text-[30px] font-extrabold uppercase leading-none md:text-[38px]', ahead ? 'text-up' : 'text-down')}>{ahead ? 'You’re ahead' : 'You’re behind'}</p>
              <p className="mt-1.5 text-[15px] tabular-nums text-muted">Price to beat <span className="text-ink">{pct(round.start)}</span> · now <span className={ahead ? 'text-up' : 'text-down'}>{pct(live)}</span></p>
            </>
          ) : (
            <>
              <p className={clsx('font-display text-[30px] font-extrabold uppercase leading-none md:text-[38px]', round.won ? 'text-up' : 'text-down')}>{round.won ? 'You called it' : 'Not this time'}</p>
              <p className="mt-1.5 text-[15px] tabular-nums text-muted">{pct(round.start)} to {pct(round.end)}. On Momentum Markets that’s a Swing, and it pays.</p>
            </>
          )}
        </div>

        <div className="flex shrink-0 gap-2">
          {still ? (
            <OpenApp big>Open the app</OpenApp>
          ) : round.at === 'done' ? (
            <>
              <button onClick={again} className="pill flex h-14 items-center rounded-[14px] px-6 text-[17px] font-semibold">Again</button>
              <OpenApp big>Trade it for real</OpenApp>
            </>
          ) : (
            (['up', 'down'] as const).map((side) => {
              const picked = round.at === 'live' && round.side === side
              return (
                <button key={side} onClick={() => call(side)} disabled={round.at === 'live' || !ready}
                  className={clsx('flex h-14 min-w-[136px] items-center justify-center gap-2 rounded-[14px] px-7 text-[18px] font-bold tabular-nums transition-opacity',
                    side === 'up' ? 'pill-yes' : 'pill-no', round.at === 'live' && !picked && 'opacity-30', picked && 'ring-2 ring-ink')}>
                  {side === 'up' ? '▲ Up' : '▼ Down'}{picked && <span className="opacity-70">· {left}</span>}
                </button>
              )
            })
          )}
        </div>
      </div>
      <ScrollCue />
    </section>
  )
}

/**
 * The way into the app: a dark key with a hairline edge, the label, and a
 * volt tile with an arrow that nudges out on hover.
 */
function OpenApp({ big = false, className, children }: { big?: boolean; className?: string; children: ReactNode }) {
  return (
    <a href={APP_URL}
      className={clsx('group flex shrink-0 items-center font-semibold text-ink ring-1 ring-tint/15 transition-colors hover:bg-tint/[0.1] hover:ring-tint/25',
        big ? 'h-14 gap-4 rounded-[14px] bg-tint/[0.06] pl-6 pr-2 text-[17px]' : 'h-10 gap-3 rounded-[11px] bg-tint/[0.06] pl-4 pr-1.5 text-[14px]', className)}>
      {children}
      <span aria-hidden className={clsx('grid place-items-center bg-accent text-on-accent', big ? 'size-10 rounded-[10px]' : 'size-7 rounded-[7px]')}>
        <svg viewBox="0 0 24 24" className={clsx('transition-transform duration-200 group-hover:-translate-y-px group-hover:translate-x-px', big ? 'size-5' : 'size-4')} fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round"><path d="M7 17 17 7M8 7h9v9" /></svg>
      </span>
    </a>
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
      className={clsx('pointer-events-none absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.2em] text-dim transition-opacity duration-300', gone && 'opacity-0')}>
      Scroll
      <svg viewBox="0 0 24 24" className="size-4 animate-nudge" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 4v15M6 13l6 6 6-6" /></svg>
    </span>
  )
}

// ---- The worked examples ---------------------------------------------------

/** A layer of a screen lifted toward the viewer, for depth. */
const lift = (z: number) => ({ transform: `translateZ(${z}px)` })

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="puff flex h-[470px] w-full flex-col rounded-[26px] p-5 [transform-style:preserve-3d] md:p-6">
      <p className="text-[15px] font-semibold">{title}</p>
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

const SWING_PTS = [62.0, 61.6, 62.3, 61.1, 61.8, 63.0, 62.6, 64.1, 63.7, 65.0, 65.4] as const
// Played 30% slower than the others, so the line and the payout can be followed.
const SWING_MS = [325, 1950, 3380] as const
function SwingDemo({ active }: { active: boolean }) {
  const { step, p } = usePlay(SWING_MS, active)
  const prog = step === 0 ? 0 : step === 1 ? p : 1
  const live = at(SWING_PTS, prog)
  const left = Math.round(300 * (1 - prog))
  return (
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
      <Result show={step === 2} z={70}>Up wins: you get <b className="text-up">$18.18</b></Result>
    </Card>
  )
}

const PERPS_PTS = [62, 61.4, 62.8, 63.5, 63.0, 64.6, 66.2, 65.5, 67.4, 68.9, 70] as const
const PERPS_MS = [325, 1950, 3380] as const
const CONTRACTS = 500 / 0.62
function PerpsDemo({ active }: { active: boolean }) {
  const { step, p } = usePlay(PERPS_MS, active)
  const prog = step === 0 ? 0 : step === 1 ? p : 1
  const mark = at(PERPS_PTS, prog)
  const pnl = CONTRACTS * (mark - 62) / 100
  return (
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
      <Result show={step === 2} z={70}>8¢ on the price, <b className="text-up">+64%</b> on your $100</Result>
    </Card>
  )
}

const PLAY_MS = [350, 450, 600, 2600] as const
function PlayDemo({ active }: { active: boolean }) {
  const { step } = usePlay(PLAY_MS, active)
  const fired = step >= 3
  return (
    <Card title="Bills to win · Long 5x from 62¢">
      <div style={lift(40)} className={clsx('mt-4 rounded-[16px] p-4 transition-colors duration-300', fired ? 'bg-accent text-on-accent' : 'bg-tint/[0.05]')}>
        <p className={clsx('text-[12px] font-semibold', fired ? 'text-on-accent/70' : 'text-muted')}>{fired ? 'Fired' : 'Armed'}</p>
        <p className="mt-1 text-[17px] font-semibold leading-snug">If the Bills score a touchdown, close my long</p>
      </div>
      <ul className="mt-4 space-y-2" style={lift(16)}>
        <Play show={step >= 1} clock="Q3 4:12">Pass complete, 14 yards to the 6</Play>
        <Play show={step >= 2} clock="Q3 3:31" hot>Touchdown, Bills</Play>
      </ul>
      <Result show={fired} z={70}>Closed at 74¢: <b className="text-up">+$96.77</b>, while you were watching</Result>
    </Card>
  )
}

const LOCK_MS = [550, 600, 3000] as const
function LockDemo({ active }: { active: boolean }) {
  const { step } = usePlay(LOCK_MS, active)
  return (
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

function Result({ show, z, children }: { show: boolean; z: number; children: ReactNode }) {
  return (
    <div style={lift(z)} className={clsx('mt-auto rounded-[14px] bg-raised px-4 py-3 text-center text-[15px] text-second ring-1 ring-tint/10 transition-all duration-300', show ? 'opacity-100' : 'translate-y-2 opacity-0')}>
      {children}
    </div>
  )
}

// ---- The page ---------------------------------------------------------------

const V = ({ children }: { children: ReactNode }) => <span className="text-accent">{children}</span>

/** What a momentum market is, set against the outcome markets everyone knows. */
/**
 * Why momentum, when outcome markets can already be sold mid-game: a small
 * swing pays far more (the worked examples: 40 to 45 is +12.5% held, a Swing
 * call bought at 55¢ pays $1, +82%, and 5x on Perps is +62.5%), there is a
 * fresh market every five minutes, it settles as it goes, and a blowout still
 * trades.
 */
const VERSUS = [
  ['A swing from 40 to 45', '+12% on your stake', '+82% on a Swing call, +62% at 5x'],
  ['Markets in a game', 'One: who wins', 'A new one every five minutes'],
  ['Settles', 'At the final whistle', 'Every five minutes, or when you close'],
  ['A blowout', 'Nothing left to win', 'Still a fresh call every five minutes'],
  ['Leverage', 'None', 'Up to 5x'],
] as const

function Versus() {
  return (
    <section aria-label="A new kind of market" className="reveal @container py-10 md:py-16">
      <h2 className="font-display text-[length:clamp(48px,11cqi,132px)] font-extrabold uppercase leading-[0.86]">A new kind of <V>market.</V></h2>
      {/* One line from small tablets up: 37.86em wide in Archivo 400, so 2.5cqi fits. Phones wrap it. */}
      <p className="mt-5 text-[18px] leading-snug text-second sm:whitespace-nowrap sm:text-[length:clamp(15px,2.5cqi,26px)]">
        Prediction markets pay you for who wins. <span className="text-ink">Momentum markets pay you for every swing.</span>
      </p>
      <div className="flat mt-8 overflow-hidden rounded-[24px] md:mt-10">
        <div className="grid grid-cols-2 border-b border-line md:grid-cols-[0.8fr_1fr_1fr]">
          <span className="hidden md:block" />
          <p className="px-5 py-4 text-[13px] font-bold uppercase tracking-[0.14em] text-muted md:px-7 md:py-5">Outcome markets</p>
          <p className="flex items-center gap-2 border-l border-line px-5 py-4 text-[13px] font-bold uppercase tracking-[0.14em] text-accent md:px-7 md:py-5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/momentum-icon.svg" alt="" width={18} height={18} />Momentum markets
          </p>
        </div>
        {VERSUS.map(([label, outcome, momentum], i) => (
          <div key={label} className={clsx('grid grid-cols-2 md:grid-cols-[0.8fr_1fr_1fr]', i > 0 && 'border-t border-line')}>
            <p className="col-span-2 px-5 pt-4 text-[13px] text-muted md:col-span-1 md:px-7 md:py-6 md:text-[16px]">{label}</p>
            <p className="px-5 pb-4 pt-1.5 text-[17px] text-muted md:px-7 md:py-6 md:text-[22px]">{outcome}</p>
            <p className="border-l border-line px-5 pb-4 pt-1.5 text-[17px] font-semibold text-ink md:px-7 md:py-6 md:text-[22px]">{momentum}</p>
          </div>
        ))}
      </div>
      <p className="mt-3 text-[13px] text-muted">Worked examples, before fees: a Swing call bought at 55¢, a Perps long at 5x.</p>
    </section>
  )
}

const FEATURES = [
  { id: 'swing', kicker: 'Swing', title: <>Up or down. <V>Five minutes.</V></>, sub: 'Call where a team’s win chance goes next. Right call, and it pays the moment the window closes.', Demo: SwingDemo },
  { id: 'perps', kicker: 'Perps', title: <>Ride the <V>run.</V></>, sub: 'Go long or short a team’s win chance at up to 5x. Close whenever you like, no waiting for the whistle.', Demo: PerpsDemo },
  { id: 'play', kicker: 'On a play', title: <>Out on the <V>touchdown.</V></>, sub: 'Set an order to fire on a play. It closes the second they score.', Demo: PlayDemo },
  { id: 'lock', kicker: 'Lock profit', title: <>Lock in the <V>win.</V></>, sub: 'Up on a bet on World or Polymarket? Short it here and you win either way.', Demo: LockDemo },
] as const

function Feature({ kicker, title, sub, Demo, flip }: { kicker: string; title: ReactNode; sub: string; Demo: (p: { active: boolean }) => ReactNode; flip: boolean }) {
  const ref = useRef<HTMLElement>(null)
  const active = useInView(ref)
  return (
    <section ref={ref} aria-label={kicker} className="grid items-center gap-8 py-10 md:grid-cols-2 md:gap-14 md:py-14">
      <div className={clsx('reveal @container', flip && 'md:order-2')}>
        <h2 className="font-display text-[length:clamp(56px,17cqi,140px)] font-extrabold uppercase leading-[0.84]">{title}</h2>
        <p className="mt-6 max-w-md text-[18px] leading-relaxed text-second md:text-[20px]">{sub}</p>
      </div>
      <div className={clsx('flex justify-center', flip && 'md:order-1')}>
        <div className="w-full max-w-[440px]"><Demo active={active} /></div>
      </div>
    </section>
  )
}

export function Landing() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ready, setReady] = useState(false)
  // The header is clear at the top, so the headline's glow runs under it
  // instead of stopping at its edge; it takes a background once the page moves.
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 8)
    on()
    window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])

  // Always open at the top: a reload shouldn't drop you mid-way down.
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
    import('./balls').then(({ start }) => {
      if (gone) return
      try { stage = start(c, { reduced: reducedMotion() }); setReady(true) } catch { /* no WebGL: the page reads fine without it */ }
    }).catch(() => undefined)
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) e.target.setAttribute('data-in', '') }), { threshold: 0.3 })
    document.querySelectorAll('.reveal').forEach((el) => io.observe(el))
    return () => { gone = true; stage?.stop(); io.disconnect() }
  }, [])

  return (
    <div className="overflow-x-clip">
      <header className={clsx('fixed inset-x-0 top-0 z-30 transition-[background-color,backdrop-filter] duration-300', scrolled ? 'bg-page/80 backdrop-blur-xl' : 'bg-transparent')}>
        <div className="mx-auto flex h-16 max-w-[1280px] items-center justify-between px-5 md:px-8">
          <a href="#top" aria-label="Momentum Markets, back to the top"><Wordmark /></a>
          <OpenApp>Open app</OpenApp>
        </div>
      </header>

      <main id="top" className="pb-4">
        <Hero />

        <div className="mx-auto max-w-[1280px] px-5 md:px-8">
          <Versus />
          {FEATURES.map((f, i) => <Feature key={f.id} kicker={f.kicker} title={f.title} sub={f.sub} Demo={f.Demo} flip={i % 2 === 1} />)}

          <section aria-label="Where the price comes from" className="reveal mt-6 border-y border-line py-10 text-center md:mt-10 md:py-12">
            <p className="flex items-center justify-center gap-2">
              {(['world', 'polymarket', 'kalshi'] as const).map((id) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={id} src={`/venues/${id}.png`} alt="" width={32} height={32} className="size-8 rounded-[9px] ring-1 ring-tint/10" />
              ))}
            </p>
            <p className="mx-auto mt-5 max-w-2xl text-[22px] font-semibold leading-snug md:text-[30px]">Every price is the middle of World, Polymarket and Kalshi.</p>
            <p className="mt-2 text-[16px] text-muted md:text-[18px]">Built on the outcome markets, so no one venue can move yours.</p>
          </section>

          <section className="grid items-center gap-6 py-12 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] md:py-16">
            <div className="reveal @container order-2 md:order-1">
              <h2 className="whitespace-nowrap font-display text-[length:clamp(40px,11.4cqi,120px)] font-extrabold uppercase leading-[0.9]">
                Trade the <span className="momentum-word">momentum</span>
              </h2>
              <p className="mt-5 max-w-lg text-[18px] leading-relaxed text-second md:text-[20px]">Momentum markets on every NFL and Premier League game, from kickoff to the final whistle.</p>
              <ul className="mt-6 flex flex-wrap gap-2 text-[13px] font-medium text-second">
                {['Up or Down every 5 min', 'Long or short at 5x', 'NFL and Premier League'].map((t) => (
                  <li key={t} className="rounded-full bg-tint/[0.05] px-3 py-1.5 ring-1 ring-tint/10">{t}</li>
                ))}
              </ul>
              <OpenApp big className="mt-8 w-fit">Open the app</OpenApp>
            </div>
            <canvas ref={canvas} aria-hidden className={clsx('order-1 h-[260px] w-full transition-opacity duration-1000 md:order-2 md:h-[520px]', ready ? 'opacity-100' : 'opacity-0')} />
          </section>
        </div>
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
