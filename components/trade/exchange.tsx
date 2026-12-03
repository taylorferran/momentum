'use client'

// The Swing and Perps exchange for one game, for every page of that game:
// the Feed worked out each second, the practice account, the keeper's step,
// and how each order is signed (the one-tap session key, else Solflare).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLive } from '@/lib/client/live'
import * as S from '@/lib/client/session'
import { feeds, sigma as sigmaOf, twapAt, type FeedSet, type Result } from '@/lib/sim/feed'
import { emptyAccount, faucet as faucetOf, step, type Account, type Ctx, type Via } from '@/lib/sim/exchange'
import { signMessage } from '@/lib/client/wallet'
import { useGame } from '../screens/data'

type Out = { a: Account; ok: boolean; message: string }

export interface Exchange {
  fs: FeedSet
  ctx: Ctx
  acct: Account
  sigma(r: Result): number
  replay: boolean
  /** Address that trades, when a Solflare wallet is connected. */
  wallet: string | null
  session: S.Session | null
  /** Null until known. */
  canSession: boolean | null
  startSession(l: S.Limits): Promise<string | null>
  endSession(): Promise<void>
  /** Sign an order (session key if it can, else Solflare) and apply it. `risk` counts against the session's caps. */
  run(text: string, risk: number, f: (a: Account, via: Via) => Out): Promise<{ ok: boolean; message: string }>
  faucet(): void
  pick: Result
  setPick(r: Result): void
  /** Ask to connect Solflare. */
  needWallet: boolean
  setNeedWallet(on: boolean): void
  toast: { id: string; text: string; tone: 'up' | 'down' | 'info' } | null
}

const Ctx_ = createContext<Exchange | null>(null)

export function useExchange(): Exchange {
  const v = useContext(Ctx_)
  if (!v) throw new Error('useExchange outside ExchangeProvider')
  return v
}

const KEY = (wallet: string, game: string, replay: boolean) => `gameday_sim_${replay ? 'replay' : 'live'}_${wallet}_${game}`

function read(k: string): Account | null {
  try {
    const raw = localStorage.getItem(k)
    const a = raw ? (JSON.parse(raw) as Account) : null
    return a?.v === 1 ? a : null
  } catch { return null }
}

export function ExchangeProvider({ children }: { children: ReactNode }) {
  const d = useGame()
  const live = useLive()
  const replay = d.state.meta.mode !== 'live'
  const wallet = live.wallet?.account.address ?? null
  const owner = wallet ?? 'guest'
  const [tick, setTick] = useState(0)
  const [acct, setAcct] = useState<Account>(() => emptyAccount(d.now))
  const [session, setSession] = useState<S.Session | null>(null)
  const [canSession, setCanSession] = useState<boolean | null>(null)
  const [pick, setPick] = useState<Result>('home')
  const [needWallet, setNeedWallet] = useState(false)
  const [toast, setToast] = useState<Exchange['toast']>(null)
  const storeKey = KEY(owner, d.game.id, replay)
  const loaded = useRef<string | null>(null)
  const acctRef = useRef(acct)
  acctRef.current = acct

  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 1000); return () => clearInterval(t) }, [])
  useEffect(() => { void S.supported().then(setCanSession) }, [])
  useEffect(() => { setSession(wallet ? S.load(wallet) : null) }, [wallet])
  useEffect(() => {
    loaded.current = storeKey
    setAcct(read(storeKey) ?? emptyAccount(d.now))
    // Only on a change of wallet or game: d.now is read once here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeKey])

  const now = replay ? d.now : Math.max(d.now, Date.now() / 1000)
  const venues = useMemo(() => d.state.meta.venues.filter((v) => v !== 'mentioned'), [d.state.meta.venues])
  const fs = useMemo(() => feeds(d.game, d.markets, d.series, d.events, venues, Math.floor(now), replay),
    // tick re-reads the clock once a second in live mode
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [d.game, d.markets, d.series, d.events, venues, Math.floor(now), replay, tick])
  const ctx = useMemo<Ctx>(() => ({ fs, twap: (r, t) => twapAt(d.game, d.markets, d.series, venues, r, t, fs.now, replay) }), [fs, d.game, d.markets, d.series, venues, replay])
  const sigmas = useMemo(() => new Map(fs.feeds.map((f) => [f.result, sigmaOf(f.line, replay ? 60 : 900)])), [fs, replay])

  // The keeper's step, once per second of Feed time. A replay sought backwards starts the practice account again.
  useEffect(() => {
    if (loaded.current !== storeKey) return
    setAcct((a) => {
      if (fs.now < a.t - 2) {
        const fresh = { ...emptyAccount(fs.now), cash: a.faucets * 1000, faucets: a.faucets }
        return { ...fresh, notes: [{ id: 'back', t: fs.now, text: 'The replay went back, so the practice account started again', tone: 'info' as const }] }
      }
      return fs.now > a.t ? step(a, ctx) : a
    })
  }, [fs, ctx, storeKey])

  useEffect(() => {
    if (loaded.current !== storeKey) return
    try { localStorage.setItem(storeKey, JSON.stringify(acct)) } catch { /* full or private */ }
  }, [acct, storeKey])

  // The newest note shows as a toast.
  const lastNote = acct.notes[0]
  const seen = useRef<string | null>(null)
  useEffect(() => {
    if (!lastNote || seen.current === lastNote.id) return
    const first = seen.current === null
    seen.current = lastNote.id
    if (first) return
    setToast({ id: lastNote.id, text: lastNote.text, tone: lastNote.tone })
  }, [lastNote])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 4500)
    return () => clearTimeout(t)
  }, [toast])

  const run = useCallback<Exchange['run']>(async (text, risk, f) => {
    if (!live.wallet) { setNeedWallet(true); return { ok: false, message: 'Connect Solflare to trade.' } }
    const order = `${text}\n${d.game.id}\n${new Date().toISOString()}`
    let via: Via = 'wallet'
    try {
      if (session && !S.refuse(session, risk)) {
        const r = await S.sign(session, order, risk)
        setSession(r.session)
        via = 'session'
      } else {
        await signMessage(live.wallet, `Gameday order (devnet preview)\n${order}`)
      }
    } catch (e) {
      const m = (e as Error).message
      return { ok: false, message: /reject|cancel|denied/i.test(m) ? 'Cancelled in Solflare.' : m }
    }
    const r = f(acctRef.current, via)
    if (r.ok) {
      acctRef.current = r.a
      setAcct(r.a)
      setToast({ id: `run${Date.now()}`, text: `${r.message}${via === 'session' ? ' · one-tap' : ' · signed in Solflare'}`, tone: 'info' })
    }
    return { ok: r.ok, message: r.message }
  }, [live.wallet, session, d.game.id])

  const value: Exchange = {
    fs, ctx, acct, replay, wallet, session, canSession, pick, setPick, needWallet, setNeedWallet, toast, run,
    sigma: (r) => sigmas.get(r) ?? 0.002,
    faucet: () => setAcct((a) => faucetOf(a, fs.now).a),
    startSession: async (l) => {
      if (!live.wallet) { setNeedWallet(true); return 'Connect Solflare first.' }
      try { setSession(await S.start(live.wallet, l)); return null } catch (e) {
        const m = (e as Error).message
        return /reject|cancel|denied/i.test(m) ? 'Cancelled in Solflare.' : m
      }
    },
    endSession: async () => { if (wallet) await S.end(wallet); setSession(null) },
  }
  return <Ctx_.Provider value={value}>{children}</Ctx_.Provider>
}
