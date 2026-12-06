'use client'

import { useEffect, useRef } from 'react'
import type { FeedEvent } from '@/lib/model/types'
import { affects, holdings } from '@/lib/model/affects'
import { useLive } from '@/lib/client/live'

const KINDS = new Set<FeedEvent['kind']>(['word', 'score', 'move', 'injury', 'status'])

/** Browser alerts for what touches your positions, only while this tab is in the background. */
export function Alerts() {
  const { state, alerts } = useLive()
  const seen = useRef<{ game: string; ids: Set<string> } | null>(null)

  useEffect(() => {
    const events = Object.values(state?.events ?? {})
    if (!events.length) return
    const game = events[0]!.gameId
    const before = seen.current
    seen.current = { game, ids: new Set(events.map((e) => e.id)) }
    // The first look at a game is its past, not news.
    if (!before || before.game !== game || !alerts || !document.hidden) return
    const held = holdings(Object.values(state!.positions).filter((p) => p.gameId === game))
    const fresh = events.filter((e) => !before.ids.has(e.id) && KINDS.has(e.kind) && affects(e, held) && Date.now() - Date.parse(e.at) < 180_000)
    for (const e of fresh.slice(0, 2)) {
      try {
        const n = new Notification(e.title, { body: [e.clock, e.detail].filter(Boolean).join(', '), tag: e.id, icon: '/momentum-app-icon.svg' })
        n.onclick = () => { window.focus(); n.close() }
      } catch { /* phones only allow alerts from an installed app */ }
    }
  }, [state, alerts])
  return null
}
