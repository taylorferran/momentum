'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { applyPatch } from '../model/diff'
import type { Patch, ViewState } from '../model/types'
import * as W from './wallet'
import { call } from './api'
import { toBase64 } from './trade'

type Link = 'connecting' | 'open' | 'lost'

export interface LiveValue {
  state: ViewState | null
  link: Link
  sid: string | null
  wallet: W.Connected | null
  /** The wallet has signed in to Mentioned and can trade. */
  signedIn: boolean
  connect(w: Parameters<typeof W.connect>[0]): Promise<void>
  disconnect(): Promise<void>
  signIn(): Promise<void>
  /** A wallet being looked at without connecting it (read only). */
  viewing: string | null
  view(address: string | null): void
  replay(action: string, value?: number): Promise<void>
  /** Watching the recorded game instead of live data. */
  replaying: boolean
  /** Switch, and go to the page that has it. */
  setReplaying(on: boolean, path: string): void
  /** Browser alerts are on. */
  alerts: boolean
  setAlerts(on: boolean): Promise<string | null>
}

/** Exported for the render test; components use useLive(). */
export const Ctx = createContext<LiveValue | null>(null)

export function useLive(): LiveValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useLive outside LiveProvider')
  return v
}

const SID_KEY = 'gameday_sid'
const WALLET_KEY = 'gameday_wallet'
const VIEW_KEY = 'gameday_view'
const REPLAY_KEY = 'gameday_replay'
const ALERTS_KEY = 'gameday_alerts'
export const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

function getSid(): string {
  try {
    const had = sessionStorage.getItem(SID_KEY)
    if (had) return had
    const sid = crypto.randomUUID()
    sessionStorage.setItem(SID_KEY, sid)
    return sid
  } catch {
    return crypto.randomUUID()
  }
}

const store = {
  get: () => { try { return localStorage.getItem(WALLET_KEY) } catch { return null } },
  set: (v: string | null) => {
    try { v === null ? localStorage.removeItem(WALLET_KEY) : localStorage.setItem(WALLET_KEY, v) } catch { /* private mode */ }
  },
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const gameId = /^\/game\/([a-z0-9-]+)/.exec(pathname)?.[1] ?? null
  const [sid, setSid] = useState<string | null>(null)
  const [state, setState] = useState<ViewState | null>(null)
  const [link, setLink] = useState<Link>('connecting')
  const [wallet, setWallet] = useState<W.Connected | null>(null)
  const [sessionWallet, setSessionWallet] = useState<string | null>(null)

  const [viewing, setViewing] = useState<string | null>(null)
  const [replaying, setReplay] = useState(false)
  const [alerts, setAlertsOn] = useState(false)
  const alertsRef = useRef(false)
  alertsRef.current = alerts

  // A shared link (?wallet=) opens that wallet's positions, read only.
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('wallet')
    let saved: string | null = null
    try { saved = sessionStorage.getItem(VIEW_KEY) } catch { /* private mode */ }
    const v = fromUrl ?? saved
    if (v && ADDRESS_RE.test(v)) setViewing(v)
    try { if (sessionStorage.getItem(REPLAY_KEY) === '1') setReplay(true) } catch { /* private mode */ }
    try { if (localStorage.getItem(ALERTS_KEY) === '1' && 'Notification' in window && Notification.permission === 'granted') setAlertsOn(true) } catch { /* private mode */ }
    setSid(getSid())
  }, [])

  const view = useCallback((a: string | null) => {
    setViewing(a)
    try { a ? sessionStorage.setItem(VIEW_KEY, a) : sessionStorage.removeItem(VIEW_KEY) } catch { /* private mode */ }
    // Drop a shared wallet from the address bar so closing it sticks on reload.
    if (!a && window.location.search) window.history.replaceState(null, '', window.location.pathname)
  }, [])

  const setReplaying = useCallback((on: boolean, path: string) => {
    // Never show one source's records under the other's label.
    setState(null)
    setReplay(on)
    try { on ? sessionStorage.setItem(REPLAY_KEY, '1') : sessionStorage.removeItem(REPLAY_KEY) } catch { /* private mode */ }
    router.push(path)
  }, [router])

  /** Resolves to a reason when alerts can't be turned on. */
  const setAlerts = useCallback(async (on: boolean): Promise<string | null> => {
    if (on) {
      if (!('Notification' in window)) return 'This browser doesn’t support alerts.'
      const p = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
      if (p !== 'granted') return 'Alerts are blocked for this site in your browser settings.'
    }
    setAlertsOn(on)
    try { on ? localStorage.setItem(ALERTS_KEY, '1') : localStorage.removeItem(ALERTS_KEY) } catch { /* private mode */ }
    return null
  }, [])

  const address = wallet?.account.address ?? null
  const signedIn = !!address && address === sessionWallet
  const live = state?.meta.mode === 'live'

  // Restore the last wallet without a prompt.
  useEffect(() => {
    const name = store.get()
    if (!name) return
    let done = false
    const tryIt = () => {
      if (done) return
      const w = W.listWallets().find((x) => x.name === name)
      if (!w) return
      done = true
      W.connect(w, true).then((c) => { if (c) setWallet(c) }).catch(() => undefined)
    }
    tryIt()
    const off = W.onWalletsChange(tryIt)
    return off
  }, [])

  useEffect(() => {
    if (!wallet) return
    return W.onAccountChange(wallet, (account) => {
      if (!account) { setWallet(null); store.set(null) }
      else if (account.address !== wallet.account.address) setWallet({ wallet: wallet.wallet, account })
    })
  }, [wallet])

  useEffect(() => {
    if (!live) return
    call<{ wallet: string | null }>('/api/mentioned/session').then((r) => setSessionWallet(r.wallet)).catch(() => undefined)
  }, [live, address])

  // One stream per page. Closed while the tab is hidden, so nothing is polled for nobody.
  useEffect(() => {
    if (!sid) return
    let es: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let delay = 1_000
    let stopped = false

    const open = () => {
      if (stopped || es) return
      const q = new URLSearchParams({ sid })
      if (gameId) q.set('game', gameId)
      const shown = viewing ?? address
      if (shown) q.set('wallet', shown)
      if (viewing) q.set('view', '1')
      if (replaying) q.set('replay', '1')
      setLink((l) => (l === 'lost' ? l : 'connecting'))
      const source = new EventSource(`/api/stream?${q}`)
      es = source
      source.addEventListener('full', (e) => {
        delay = 1_000
        setLink('open')
        setState(JSON.parse((e as MessageEvent<string>).data) as ViewState)
      })
      source.addEventListener('patch', (e) => {
        const patch = JSON.parse((e as MessageEvent<string>).data) as Patch
        setState((s) => (s ? applyPatch(s, patch) : s))
      })
      source.onerror = () => {
        // Reconnect ourselves: EventSource gives up for good on a non-200.
        source.close()
        if (es === source) es = null
        if (stopped || (document.hidden && !alertsRef.current)) return
        setLink('lost')
        retry = setTimeout(open, delay)
        delay = Math.min(delay * 2, 15_000)
      }
    }
    const close = () => {
      if (retry) { clearTimeout(retry); retry = null }
      es?.close()
      es = null
    }
    // Alerts are for while you're elsewhere, so they keep the stream open.
    const onVisibility = () => (document.hidden ? (alertsRef.current ? undefined : close()) : open())
    if (!document.hidden) open()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVisibility)
      close()
    }
  }, [sid, gameId, address, viewing, sessionWallet, replaying])

  const connect = useCallback(async (w: Parameters<typeof W.connect>[0]) => {
    const c = await W.connect(w)
    if (!c) throw new Error('That wallet has no Solana account')
    setWallet(c)
    store.set(w.name)
  }, [])

  const disconnect = useCallback(async () => {
    const c = wallet
    setWallet(null)
    setSessionWallet(null)
    store.set(null)
    await Promise.allSettled([c ? W.disconnect(c) : null, call('/api/mentioned/session', { method: 'DELETE' })])
  }, [wallet])

  const signIn = useCallback(async () => {
    if (!wallet) throw new Error('Connect a wallet first')
    const message = `Sign in to Mentioned\nTimestamp: ${Math.floor(Date.now() / 1000)}`
    const signature = toBase64(await W.signMessage(wallet, message))
    const r = await call<{ wallet: string }>('/api/mentioned/session', {
      method: 'POST', body: { wallet: wallet.account.address, signature, message },
    })
    setSessionWallet(r.wallet)
  }, [wallet])

  const replay = useCallback(async (action: string, value?: number) => {
    if (sid) await call('/api/replay', { method: 'POST', body: { sid, action, value } })
  }, [sid])

  const value = useMemo<LiveValue>(
    () => ({ state, link, sid, wallet, signedIn, connect, disconnect, signIn, replay, viewing, view, replaying, setReplaying, alerts, setAlerts }),
    [state, link, sid, wallet, signedIn, connect, disconnect, signIn, replay, viewing, view, replaying, setReplaying, alerts, setAlerts],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** True for `ms` after `key` changes, skipping the first render. Drives highlights. */
export function useFlash(key: unknown, ms = 900): boolean {
  const [on, setOn] = useState(false)
  const first = useRef(true)
  useEffect(() => {
    if (first.current) { first.current = false; return }
    setOn(true)
    const t = setTimeout(() => setOn(false), ms)
    return () => clearTimeout(t)
  }, [key, ms])
  return on
}
