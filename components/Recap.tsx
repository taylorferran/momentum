'use client'

import { useState } from 'react'
import type { Game, UnifiedPosition } from '@/lib/model/types'
import { VENUE_LABEL } from '@/lib/model/types'
import { exposure } from '@/lib/model/exposure'
import { usd } from '@/lib/model/format'
import { homeFirst } from '@/lib/matching/teams'
import { useLive } from '@/lib/client/live'

const W = 1200, H = 675

/** Draw the recap in the browser: nothing about the wallet is sent anywhere. */
export function drawRecap(ctx: CanvasRenderingContext2D, font: string, game: Game, positions: UnifiedPosition[], paper: boolean) {
  const e = exposure(positions)
  const text = (s: string, x: number, y: number, size: number, color: string, align: CanvasTextAlign = 'left', weight = 700, max?: number) => {
    ctx.font = `${weight} ${size}px ${font}`
    ctx.fillStyle = color
    ctx.textAlign = align
    let t = s
    if (max) while (t.length > 1 && ctx.measureText(t).width > max) t = `${t.slice(0, -2)}…`
    ctx.fillText(t, x, y)
  }
  ctx.fillStyle = '#F4F4F6'
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = '#177AEB'
  ctx.fillRect(0, 0, W, 8)
  const order = homeFirst(game.league) ? ['home', 'away'] as const : ['away', 'home'] as const
  text('Gameday', 64, 92, 30, '#161616')
  text(game.status === 'final' ? 'Final' : game.status === 'live' ? [game.score?.period, game.score?.clock].filter(Boolean).join(' ') || 'In progress' : 'Before the start', W - 64, 92, 30, '#6E6E73', 'right', 500)
  order.forEach((s, i) => {
    text(game[s].name, 64, 178 + i * 64, 46, '#161616', 'left', 500, 440)
    if (game.score) text(String(game.score[s]), 560, 178 + i * 64, 46, '#161616', 'right', 500)
  })
  const pnl = e.pnlUsd
  text(pnl === null ? 'No priced positions' : usd(pnl, { sign: true }), 64, 384, pnl === null ? 48 : 110, pnl === null || Math.abs(pnl) <= 0.004 ? '#6E6E73' : pnl > 0 ? '#3DA046' : '#DC3C39', 'left', 400)
  text(`${usd(e.stakedUsd)} staked across ${new Set(positions.map((p) => p.venue)).size} source${new Set(positions.map((p) => p.venue)).size === 1 ? '' : 's'}`, 64, 440, 28, '#6E6E73', 'left', 400)
  const top = positions.filter((p) => p.pnlUsd !== null && !p.tokens).sort((a, b) => Math.abs(b.pnlUsd!) - Math.abs(a.pnlUsd!)).slice(0, 5)
  top.forEach((p, i) => {
    const y = 168 + i * 88
    text(p.marketTitle, 660, y, 30, '#161616', 'left', 500, 330)
    text(`${VENUE_LABEL[p.venue]}, ${p.side === 'yes' ? 'Yes' : 'No'}`, 660, y + 34, 22, '#6E6E73', 'left', 400)
    text(usd(p.pnlUsd, { sign: true }), W - 64, y + 10, 34, Math.abs(p.pnlUsd!) <= 0.004 ? '#6E6E73' : p.pnlUsd! > 0 ? '#3DA046' : '#DC3C39', 'right', 500)
  })
  text(paper ? 'Replay of a real game, paper positions' : 'World, Polymarket and Kalshi, side by side', 64, H - 48, 24, '#6E6E73', 'left', 400)
}

export function RecapButton({ game, positions }: { game: Game; positions: UnifiedPosition[] }) {
  const { state } = useLive()
  const [note, setNote] = useState<string | null>(null)
  if (game.status === 'scheduled' || exposure(positions).pnlUsd === null) return null
  const paper = state?.meta.mode !== 'live'

  async function share() {
    setNote(null)
    const canvas = document.createElement('canvas')
    canvas.width = W
    canvas.height = H
    const ctx = canvas.getContext('2d')
    if (!ctx) return setNote('This browser can’t draw the image.')
    const font = getComputedStyle(document.body).fontFamily
    await document.fonts?.ready
    drawRecap(ctx, font, game, positions, paper)
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
    if (!blob) return setNote('This browser can’t make the image.')
    const file = new File([blob], `gameday-${game.id}.png`, { type: 'image/png' })
    if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ files: [file] }) } catch { /* closed the share sheet */ }
      return
    }
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = file.name
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    setNote('Recap saved')
  }
  return (
    <span className="relative flex items-center">
      <button onClick={() => void share()} aria-label="Share recap" title="Share recap" className="pill flex size-9 items-center justify-center rounded-[10px] text-second">
        <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 3v12M7 8l5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg>
      </button>
      {note && <span role="status" className="absolute right-0 top-11 whitespace-nowrap rounded-md bg-ink px-2 py-1 text-[12px] text-white">{note}</span>}
    </span>
  )
}
