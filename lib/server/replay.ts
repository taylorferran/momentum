// SERVER-ONLY. Replay sessions: one engine per browser tab, moved by wall clock
// only while that tab is connected, so a reload never skips the demo ahead.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ReplayEngine } from '../replay/engine'
import { fixtureSchema, type Fixture } from '../replay/fixture'
import type { ReplayStatus } from '../model/types'
import { env } from './env'

const MAX_SESSIONS = 60
const IDLE_MS = 30 * 60_000
export const SPEEDS = [1, 2, 5, 10, 30, 60] as const
/** A whole game rather than a short script: it opens fast. */
const LONG_MS = 20 * 60_000

let cached: Fixture | null = null
export function loadFixture(): Fixture {
  if (cached) return cached
  // A bare file name only: the fixture is chosen by env, but never from outside fixtures/.
  const name = path.basename(env.replayFixture)
  const file = path.join(process.cwd(), 'fixtures', name)
  const parsed = fixtureSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
  if (!parsed.success) throw new Error(`fixtures/${name}: ${parsed.error.issues[0]?.message}`)
  return (cached = parsed.data)
}

export class ReplaySession {
  readonly engine: ReplayEngine
  playing: boolean
  speed = 1
  version = 0
  viewers = 0
  lastSeen = Date.now()
  private lastTick = Date.now()

  constructor(fixture: Fixture, readonly frozen: boolean) {
    this.engine = new ReplayEngine(fixture)
    // Starts paused: the demo opens on the slate and presses play on the game.
    this.playing = false
    if (fixture.durationMs > LONG_MS) this.speed = 30
    if (frozen) this.engine.seek(fixture.mockAtMs)
  }

  /** Called by the stream's tick. Several tabs on one session share the clock. */
  tick() {
    const now = Date.now()
    const dt = Math.min(now - this.lastTick, 2_000)
    this.lastTick = now
    this.lastSeen = now
    if (!this.playing || this.frozen || this.engine.time >= this.engine.duration) return
    this.engine.seek(this.engine.time + dt * this.speed)
    if (this.engine.time >= this.engine.duration) this.playing = false
    this.version++
  }

  attach(): () => void {
    this.viewers++
    this.lastTick = Date.now()
    let released = false
    return () => {
      if (released) return
      released = true
      this.viewers--
      this.lastSeen = Date.now()
    }
  }

  control(action: 'play' | 'pause' | 'restart' | 'next' | 'seek' | 'speed', value?: number) {
    this.lastSeen = Date.now()
    if (this.frozen) return
    switch (action) {
      case 'play':
        if (this.engine.time >= this.engine.duration) this.engine.restart()
        this.playing = true
        break
      case 'pause': this.playing = false; break
      case 'restart': this.engine.restart(); this.playing = true; break
      // Land just before the moment, so it plays out on screen.
      case 'next': {
        const t = this.engine.nextMoment()
        if (t !== null) this.engine.seek(Math.max(this.engine.time, t - 1_500 * this.speed))
        this.playing = true
        break
      }
      case 'seek': if (value !== undefined) this.engine.seek(value); break
      case 'speed': if (value !== undefined && (SPEEDS as readonly number[]).includes(value)) this.speed = value
    }
    this.version++
  }

  status(): ReplayStatus | null {
    if (this.frozen) return null
    const f = this.engine.fixture
    return {
      title: f.title, kind: f.kind, gameId: f.focusGameId,
      // Whole seconds: the bar doesn't need a patch every tick.
      t: Math.floor(this.engine.time / 1000) * 1000, duration: f.durationMs,
      playing: this.playing, speed: this.speed,
    }
  }
}

export class ReplayStore {
  private sessions = new Map<string, ReplaySession>()

  get(sid: string): ReplaySession {
    let s = this.sessions.get(sid)
    if (!s) {
      this.sweep()
      s = new ReplaySession(loadFixture(), env.mode === 'mock')
      this.sessions.set(sid, s)
    }
    return s
  }

  find = (sid: string) => this.sessions.get(sid) ?? null

  private sweep() {
    const idle = [...this.sessions].filter(([, s]) => s.viewers === 0).sort((a, b) => a[1].lastSeen - b[1].lastSeen)
    for (const [sid, s] of idle) {
      if (Date.now() - s.lastSeen > IDLE_MS || this.sessions.size >= MAX_SESSIONS) this.sessions.delete(sid)
    }
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('Too many replay sessions')
  }
}
