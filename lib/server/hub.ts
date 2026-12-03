// SERVER-ONLY. The process-wide hub: one live poller set and one replay store,
// kept on globalThis so dev hot reloads don't start a second set of pollers.

import type { Meta, Venue, ViewState } from '../model/types'
import { VENUES } from '../model/types'
import { withoutVenues } from '../model/hide'
import { env } from './env'
import { LiveHub } from './live'
import { loadFixture, ReplayStore } from './replay'

// Pollers are chosen when the hub is made, so a change to which venues are on
// (or a reload of this code with a new default) starts a fresh hub. Viewers on
// the old one keep it until their page reconnects.
const CONFIG = JSON.stringify([env.mode, env.leagues, env.showKalshi, env.showMentioned, env.showEspn, env.showNews])
const g = globalThis as unknown as { __gameday?: { live: LiveHub; replay: ReplayStore; config?: string } }
if (g.__gameday?.config !== CONFIG) g.__gameday = { live: new LiveHub(), replay: new ReplayStore(), config: CONFIG }
export const hub = g.__gameday

export interface Viewer {
  sid: string
  gameId: string | null
  wallet: string | null
  walletKind: Meta['walletKind']
  session: string | null
  /** Watch the recorded game even though this process runs live data. */
  replay: boolean
}

/** The recorded game a live viewer can switch to, if there is a readable one. */
let demo: Meta['demo'] | null = null
function demoGame(): Meta['demo'] {
  if (demo === null) {
    try {
      const f = loadFixture()
      demo = { gameId: f.focusGameId, title: f.title }
    } catch { demo = undefined }
  }
  return demo
}

export interface Attached {
  /** Advance time (replay) and report a number that changes when the state does. */
  version(): number
  view(): ViewState
  release(): void
}

const OFF = new Set<Venue>([...(env.showMentioned ? [] : ['mentioned' as const]), ...(env.showKalshi ? [] : ['kalshi' as const])])
export const SHOWN_VENUES: Venue[] = VENUES.filter((v) => !OFF.has(v))

/** Connect a viewer to whichever source this process runs. */
export function attach(v: Viewer): Attached {
  if (env.mode !== 'live' || v.replay) {
    const mode = env.mode === 'live' ? 'replay' : env.mode
    const session = hub.replay.get(v.sid)
    const release = session.attach()
    return {
      version: () => { session.tick(); return session.version },
      view: () => ({
        ...withoutVenues(session.engine.records(v.gameId), OFF),
        meta: {
          mode, serverTime: session.engine.clock, wallet: null, walletKind: 'demo',
          sources: [], replay: session.status(), venues: SHOWN_VENUES,
        },
      }),
      release,
    }
  }

  const releases = [hub.live.watchSlate()]
  if (v.gameId) releases.push(hub.live.watchGame(v.gameId))
  if (v.wallet) releases.push(hub.live.watchWallet(v.wallet, v.session))
  return {
    version: () => hub.live.version,
    view: () => ({
      ...withoutVenues(hub.live.records(v.gameId, v.wallet), OFF),
      meta: {
        mode: 'live', serverTime: new Date().toISOString(), wallet: v.wallet, walletKind: v.walletKind,
        sources: hub.live.statuses(v.wallet), replay: null, demo: demoGame(), venues: SHOWN_VENUES,
      },
    }),
    release: () => releases.forEach((r) => r()),
  }
}
