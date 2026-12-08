// The landing page's hero: a simulated game's win chance streaming across the
// screen, with plays that move it, and the price to beat when the visitor
// calls the next five seconds. Plain canvas 2D, no libraries.
//
// It is a simulation, not a real game.

export interface Tape {
  /** The win chance now, 0 to 1. */
  now: () => number
  /** Show the price to beat from now (or clear it with null). */
  call: (start: number | null) => void
  stop: () => void
}

const HZ = 60
// One football game, seen from the side the line follows.
const UP = ['Touchdown', 'Field goal', 'Sack', '45-yard catch', 'Fourth-down stop'] as const
const DOWN = ['Fumble', 'Intercepted', 'Missed field goal', 'Punt blocked', 'Three and out'] as const

interface Pt { v: number; play?: { label: string; up: boolean; delta: number } }

const gauss = () => {
  let u = 0, w = 0
  while (u === 0) u = Math.random()
  while (w === 0) w = Math.random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * w)
}

export function startTape(canvas: HTMLCanvasElement, opts: { reduced: boolean }): Tape {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no canvas')
  const css = getComputedStyle(document.documentElement)
  const tok = (n: string, f: string) => css.getPropertyValue(`--color-${n}`).trim() || f
  const C = {
    ink: tok('ink', '#F5F5F2'), page: tok('page', '#0A0A0A'), faint: tok('faint', '#3B3B38'), muted: tok('muted', '#8E8E88'), dim: tok('dim', '#64645F'), line: tok('line', '#252523'),
    surface: tok('surface', '#131313'), accent: tok('accent', '#D4FF3A'), onAccent: tok('on-accent', '#0A0A0A'), up: tok('up', '#2CD48E'), down: tok('down', '#FF4F64'),
  }
  const sans = css.getPropertyValue('--font-sans').trim() || 'sans-serif'

  // ---- The game ----
  const pts: Pt[] = []
  let v = 0.56, vel = 0, jump = 0, jumpLeft = 0, nextPlay = 3 * HZ
  const step = () => {
    vel = vel * 0.985 + gauss() * 0.000045
    v += vel + (0.5 - v) * 0.0003
    if (jumpLeft > 0) { v += jump / 10; jumpLeft-- }
    let play: Pt['play']
    if (--nextPlay <= 0) {
      const up = Math.random() < (v < 0.5 ? 0.65 : 0.4)
      const size = 0.05 + Math.random() * 0.07
      jump = up ? size : -size
      jumpLeft = 10
      nextPlay = Math.round((6 + Math.random() * 5) * HZ)
      const list = up ? UP : DOWN
      play = { label: list[Math.floor(Math.random() * list.length)]!, up, delta: Math.round(size * 100) }
      vel = 0
    }
    v = Math.min(0.94, Math.max(0.06, v))
    pts.push(play ? { v, play } : { v })
    if (pts.length > 4000) pts.splice(0, pts.length - 3000)
  }
  for (let i = 0; i < 1400; i++) step()

  // ---- Drawing ----
  let W = 0, H = 0, PX = 1.6
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    W = canvas.clientWidth; H = canvas.clientHeight
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    PX = W < 700 ? 1.1 : 1.6
  }
  resize()
  window.addEventListener('resize', resize)

  let lo = 0.4, hi = 0.7, called: { start: number; at: number } | null = null, frac = 0, travelled = 0

  const rr = (x: number, y: number, w: number, h: number, r: number) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r) }

  const draw = (t: number) => {
    ctx.clearRect(0, 0, W, H)
    const headX = Math.round(W * (W < 700 ? 0.74 : 0.7))
    const n = Math.min(pts.length, Math.ceil(headX / PX) + 3)
    const first = pts.length - n
    const xOf = (i: number) => headX - (pts.length - 1 - i + frac) * PX
    // Zoom to what's on screen, so every move looks like the move it is.
    let mn = 1, mx = 0
    for (let i = first; i < pts.length; i++) { const p = pts[i]!.v; if (p < mn) mn = p; if (p > mx) mx = p }
    if (called) { mn = Math.min(mn, called.start); mx = Math.max(mx, called.start) }
    let tlo = mn - 0.04, thi = mx + 0.04
    if (thi - tlo < 0.18) { const m = (thi + tlo) / 2; tlo = m - 0.09; thi = m + 0.09 }
    lo += (tlo - lo) * 0.05; hi += (thi - hi) * 0.05
    const top = 64, bottom = 20
    const yOf = (val: number) => top + (1 - (val - lo) / (hi - lo)) * (H - top - bottom)

    // Yard lines, running left as the game runs.
    ctx.strokeStyle = C.line
    ctx.lineWidth = 1
    const gap = 120, off = travelled % gap
    for (let x = W - off; x > -gap; x -= gap) { ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, H); ctx.stroke() }
    // Levels, every 5%.
    ctx.font = `600 12px ${sans}`
    ctx.textAlign = 'right'
    for (let g = Math.ceil(lo * 20) / 20; g < hi; g += 0.05) {
      const y = Math.round(yOf(g)) + 0.5
      ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke()
      ctx.fillStyle = C.dim; ctx.fillText(`${Math.round(g * 100)}%`, W - 12, y - 6)
    }

    // The call: the price to beat from where it was made, shaded by who's winning.
    if (called) {
      const cx = Math.max(0, xOf(called.at)), y = yOf(called.start)
      const winning = pts[pts.length - 1]!.v >= called.start
      ctx.fillStyle = winning ? C.up : C.down
      ctx.globalAlpha = 0.1
      ctx.fillRect(cx, 0, headX - cx, H)
      ctx.globalAlpha = 1
      ctx.setLineDash([6, 6]); ctx.strokeStyle = C.ink; ctx.lineWidth = 1.5
      ctx.beginPath(); ctx.moveTo(cx, y); ctx.lineTo(W, y); ctx.stroke(); ctx.setLineDash([])
      ctx.font = `600 13px ${sans}`; ctx.textAlign = 'left'; ctx.fillStyle = C.ink
      ctx.fillText('Price to beat', Math.max(cx + 8, 8), y - 8)
    }

    // The line, with a flat wash under it.
    ctx.beginPath()
    for (let i = first; i < pts.length; i++) { const x = xOf(i), y = yOf(pts[i]!.v); if (i === first) ctx.moveTo(x, y); else ctx.lineTo(x, y) }
    ctx.strokeStyle = C.accent; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke()
    ctx.lineTo(xOf(pts.length - 1), H); ctx.lineTo(xOf(first), H); ctx.closePath()
    ctx.fillStyle = C.accent; ctx.globalAlpha = 0.05; ctx.fill(); ctx.globalAlpha = 1

    // Plays: a flag on a hairline from the top, the play and what it moved,
    // and a dot where the line took it. Fades as it nears the left edge.
    for (let i = first; i < pts.length; i++) {
      const p = pts[i]!.play
      if (!p) continue
      const x = Math.round(xOf(i)) + 0.5, y = yOf(pts[i]!.v)
      ctx.globalAlpha = Math.max(0, Math.min(1, (x - 24) / 140))
      if (ctx.globalAlpha === 0) continue
      ctx.strokeStyle = C.faint; ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(x, 10); ctx.lineTo(x, y - 8); ctx.stroke()
      const delta = `${p.up ? '+' : '\u2212'}${p.delta}`
      ctx.font = `600 14px ${sans}`
      const w = Math.max(ctx.measureText(p.label).width, 40)
      const right = x + 10 + w > W - 8
      ctx.textAlign = right ? 'right' : 'left'
      const tx = right ? x - 10 : x + 10
      ctx.fillStyle = C.ink; ctx.fillText(p.label, tx, 24)
      ctx.font = `700 14px ${sans}`
      ctx.fillStyle = p.up ? C.up : C.down; ctx.fillText(delta, tx, 43)
      ctx.fillStyle = C.page; ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fill()
      ctx.fillStyle = p.up ? C.up : C.down; ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill()
      ctx.globalAlpha = 1
    }

    // The head: a ring that pulses, and the price.
    const hv = pts[pts.length - 1]!.v, hx = xOf(pts.length - 1), hy = yOf(hv)
    const ring = (t / 1100) % 1
    ctx.strokeStyle = C.accent; ctx.globalAlpha = 1 - ring; ctx.lineWidth = 2
    ctx.beginPath(); ctx.arc(hx, hy, 6 + ring * 22, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1
    ctx.fillStyle = C.accent; ctx.beginPath(); ctx.arc(hx, hy, 6, 0, Math.PI * 2); ctx.fill()
    ctx.font = `700 16px ${sans}`
    const label = `${(hv * 100).toFixed(1)}%`
    const lw = ctx.measureText(label).width + 20
    const ly = Math.min(Math.max(hy - 15, 4), H - 34)
    ctx.fillStyle = C.accent; rr(hx + 14, ly, lw, 30, 8); ctx.fill()
    ctx.fillStyle = C.onAccent; ctx.textAlign = 'left'; ctx.fillText(label, hx + 24, ly + 21)
    const ago = pts[Math.max(0, pts.length - 1 - 3 * HZ)]!.v
    const d = (hv - ago) * 100
    ctx.font = `600 12px ${sans}`
    ctx.fillStyle = d >= 0 ? C.up : C.down
    ctx.fillText(`${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)} in 3s`, hx + 16, ly + 48)
  }

  let raf = 0, last = performance.now(), acc = 0, running = true, visible = true
  const io = new IntersectionObserver(([e]) => { visible = !!e?.isIntersecting; last = performance.now() })
  io.observe(canvas)
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame)
    if (!running || !visible) { last = now; return }
    acc += Math.min(0.1, (now - last) / 1000) * HZ
    last = now
    while (acc >= 1) { step(); acc -= 1; travelled += PX }
    frac = acc
    draw(now)
  }
  if (opts.reduced) draw(0)
  else raf = requestAnimationFrame(frame)
  const onVis = () => { running = !document.hidden; last = performance.now() }
  document.addEventListener('visibilitychange', onVis)

  return {
    now: () => pts[pts.length - 1]!.v,
    call: (start) => { called = start === null ? null : { start, at: pts.length - 1 }; if (opts.reduced) draw(0) },
    stop: () => {
      cancelAnimationFrame(raf)
      io.disconnect()
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', onVis)
    },
  }
}
