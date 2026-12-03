// The landing page's one piece of real 3D: an American football and a soccer
// ball, for the NFL and the Premier League, modelled from plain shapes in code
// (no model files). The football throws a spiral and the soccer ball rolls;
// both spin harder while the page is scrolled fast and coast back down, which
// is the brand in one gesture: momentum.
//
// Loaded only on the landing page, after its text has painted.

import {
  AmbientLight, BoxGeometry, CircleGeometry, Color, DirectionalLight, Group, IcosahedronGeometry, LatheGeometry, Mesh,
  MeshStandardMaterial, PerspectiveCamera, Scene, SphereGeometry, TorusGeometry, Vector2, Vector3, WebGLRenderer,
} from 'three'

export interface Stage { stop: () => void }

function football(C: Record<'ball' | 'accent' | 'ink', Color>): Group {
  const g = new Group()
  // A prolate ball with pointed tips: a lathe of sin(πt)^0.75.
  const profile: Vector2[] = []
  for (let i = 0; i <= 48; i++) {
    const t = i / 48
    profile.push(new Vector2(1.0 * Math.pow(Math.sin(Math.PI * t), 0.75), (t - 0.5) * 3.2))
  }
  const skin = new MeshStandardMaterial({ color: C.ball, roughness: 0.55, metalness: 0.1 })
  const body = new Mesh(new LatheGeometry(profile, 64), skin)
  g.add(body)
  // Laces along the top seam, and the seam itself.
  const lace = new MeshStandardMaterial({ color: C.accent, roughness: 0.4, emissive: C.accent, emissiveIntensity: 0.25 })
  const spine = new Mesh(new BoxGeometry(0.05, 0.95, 0.05), lace)
  spine.position.set(0, 0, 1.0)
  g.add(spine)
  for (let i = 0; i < 8; i++) {
    const bar = new Mesh(new BoxGeometry(0.34, 0.045, 0.06), lace)
    bar.position.set(0, -0.42 + i * 0.12, 1.01)
    g.add(bar)
  }
  // Two stripes near the tips.
  const stripe = new MeshStandardMaterial({ color: C.ink, roughness: 0.6 })
  for (const y of [-1.05, 1.05]) {
    const r = Math.pow(Math.sin(Math.PI * (y / 3.2 + 0.5)), 0.75) * 1.0
    const ring = new Mesh(new TorusGeometry(r + 0.004, 0.035, 8, 48), stripe)
    ring.rotation.x = Math.PI / 2
    ring.position.y = y
    g.add(ring)
  }
  return g
}

function soccerBall(C: Record<'ink' | 'patch', Color>): Group {
  const g = new Group()
  const R = 1.05
  g.add(new Mesh(new SphereGeometry(R, 48, 32), new MeshStandardMaterial({ color: C.ink, roughness: 0.5 })))
  // Twelve pentagons, one at each vertex of an icosahedron.
  const ico = new IcosahedronGeometry(1, 0)
  const pos = ico.getAttribute('position')
  const seen: Vector3[] = []
  const patch = new MeshStandardMaterial({ color: C.patch, roughness: 0.55 })
  for (let i = 0; i < pos.count; i++) {
    const v = new Vector3().fromBufferAttribute(pos, i).normalize()
    if (seen.some((s) => s.distanceTo(v) < 1e-3)) continue
    seen.push(v)
    const p = new Mesh(new CircleGeometry(0.36, 5), patch)
    p.position.copy(v.clone().multiplyScalar(R + 0.002))
    p.lookAt(v.clone().multiplyScalar(2))
    g.add(p)
  }
  return g
}

export function start(canvas: HTMLCanvasElement, opts: { reduced: boolean }): Stage {
  const css = getComputedStyle(document.documentElement)
  const token = (name: string, fallback: string) => new Color(css.getPropertyValue(`--color-${name}`).trim() || fallback)
  const C = { page: token('page', '#0A0A0A'), ink: token('ink', '#F5F5F2'), accent: token('accent', '#D4FF3A'), ball: new Color('#2A2A28'), patch: new Color('#141414') }

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' })
  renderer.setClearColor(C.page, 0)
  const scene = new Scene()
  const camera = new PerspectiveCamera(32, 1, 0.1, 100)
  camera.position.set(0, 0, 11)

  scene.add(new AmbientLight(0xffffff, 0.55))
  const key = new DirectionalLight(0xffffff, 2.2)
  key.position.set(4, 5, 6)
  const rim = new DirectionalLight(C.accent, 1.6)
  rim.position.set(-5, 2, -4)
  scene.add(key, rim)

  const nfl = football(C)
  const nflHolder = new Group()
  nflHolder.add(nfl)
  nflHolder.rotation.set(0.25, 0, -1.05) // long axis leaning forward, as if thrown
  nflHolder.position.set(-1.15, 0.55, 0)
  const epl = soccerBall(C)
  epl.position.set(1.7, -1.15, -0.6)
  epl.scale.setScalar(0.92)
  scene.add(nflHolder, epl)

  let W = 0, H = 0
  const resize = () => {
    W = canvas.clientWidth; H = canvas.clientHeight
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75))
    renderer.setSize(W, H, false)
    camera.aspect = W / Math.max(1, H)
    camera.position.z = camera.aspect < 0.9 ? 13 : 11
    camera.updateProjectionMatrix()
  }
  resize()
  window.addEventListener('resize', resize)

  // Momentum: scroll speed adds spin, which then coasts back to a cruise.
  let boost = 0, lastY = window.scrollY
  const onScroll = () => { boost = Math.min(14, boost + Math.abs(window.scrollY - lastY) * 0.02); lastY = window.scrollY }
  window.addEventListener('scroll', onScroll, { passive: true })
  const pointer = new Vector2()
  const onMove = (e: PointerEvent) => pointer.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1)
  window.addEventListener('pointermove', onMove, { passive: true })

  let raf = 0, last = performance.now(), running = true, visible = true
  const io = new IntersectionObserver(([e]) => { visible = !!e?.isIntersecting })
  io.observe(canvas)
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame)
    const dt = Math.min(0.05, (now - last) / 1000)
    last = now
    if (!running || !visible) return
    const t = now / 1000
    const cruise = opts.reduced ? 0 : 1
    boost *= Math.exp(-dt * 1.6)
    nfl.rotation.y += dt * (cruise * 2.2 + boost) // the spiral
    epl.rotation.x += dt * (cruise * 0.7 + boost * 0.35)
    epl.rotation.z -= dt * (cruise * 0.25 + boost * 0.1)
    if (!opts.reduced) {
      nflHolder.position.y = 0.55 + Math.sin(t * 1.1) * 0.12
      epl.position.y = -1.15 + Math.sin(t * 1.3 + 1.4) * 0.1
      scene.rotation.y += (pointer.x * 0.18 - scene.rotation.y) * 0.05
      scene.rotation.x += (pointer.y * 0.1 - scene.rotation.x) * 0.05
    }
    renderer.render(scene, camera)
  }
  raf = requestAnimationFrame(frame)
  const onVis = () => { running = !document.hidden; last = performance.now() }
  document.addEventListener('visibilitychange', onVis)

  return {
    stop: () => {
      cancelAnimationFrame(raf)
      io.disconnect()
      window.removeEventListener('resize', resize)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('pointermove', onMove)
      document.removeEventListener('visibilitychange', onVis)
      scene.traverse((o) => {
        const m = o as Mesh
        m.geometry?.dispose()
        const mat = m.material
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose()); else mat?.dispose()
      })
      renderer.dispose()
    },
  }
}
