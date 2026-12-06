'use client'

// The Swing and Perps exchange for one game, for every page of that game.
//
// Live: the devnet programs. The Feed, books, positions, orders, triggers and
// Swing holdings are read from chain every few seconds and every action is a
// transaction (components/trade/chainActions.ts), signed by the one-tap session
// key or by Solflare. A replay: the browser simulation of the same rules
// (lib/sim), on a practice account kept in localStorage.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { address } from '@solana/kit'
import { useLive } from '@/lib/client/live'
import * as S from '@/lib/client/session'
import { onChainChange, rpc, refreshBalances, sessionSigner, walletSigner } from '@/lib/client/chain'
import { feeds, results as resultsOf, sigma as sigmaOf, twapAt, type FeedSet, type Result } from '@/lib/sim/feed'
import {
  addTrigger, cancelOrder, cancelTrigger, closeIsolated, closePerp, emptyAccount, faucet as faucetOf, health, openIsolated, perpsBook, placePerp,
  setTpSl, step, swingBuy, swingQuote, swingSell, type Account, type Ctx, type Quote, type Via, type Window,
} from '@/lib/sim/exchange'
import type { Book } from '@/lib/sim/book'
import { readGame, type ChainGame } from '@/lib/chain/game'
import { chainAccount, chainBook, chainFeeds, chainQuote, emptyLedger, type Ledger } from '@/lib/chain/view'
import { signMessage } from '@/lib/client/wallet'
import { useGame } from '../screens/data'
import { deposit as chainDeposit, faucet as chainFaucet, grantSession, runChain, withdraw as chainWithdraw, type Action } from './chainActions'

export type { Action }
type Out = { a: Account; ok: boolean; message: string }

export interface Exchange {
  fs: FeedSet
  ctx: Ctx
  acct: Account
  sigma(r: Result): number
  replay: boolean
  /** The devnet programs (live mode), rather than the simulation (a replay). */
  chain: boolean
  /** The last read of the game on chain, null until the first one lands. */
  cg: ChainGame | null
  /** Address that trades, when a Solflare wallet is connected. */
  wallet: string | null
  session: S.Session | null
  /** Null until known. */
  canSession: boolean | null
  startSession(l: S.Limits): Promise<string | null>
  endSession(): Promise<void>
  /** The Perps book for a result: on chain the resting orders and the house spline. */
  book(r: Result, size?: number): Book
  /** A Swing window's prices: on chain its book. */
  quote(w: Window): Quote
  /** Sign and send an order (session key if it can, else Solflare). `risk` counts against the session's caps. */
  act(text: string, risk: number, a: Action): Promise<{ ok: boolean; message: string }>
  /** gUSDC into or out of the trading account (chain only). */
  deposit(dollars: number): Promise<string | null>
  withdraw(dollars: number): Promise<string | null>
  faucet(): Promise<string | null>
  pick: Result
  setPick(r: Result): void
  /** Ask to connect Solflare. */
  needWallet: boolean
  setNeedWallet(on: boolean): void
  toast: { id: string; text: string; tone: 'up' | 'down' | 'info'; href?: string } | null
}

const Ctx_ = createContext<Exchange | null>(null)

export function useExchange(): Exchange {
  const v = useContext(Ctx_)
  if (!v) throw new Error('useExchange outside ExchangeProvider')
  return v
}

const KEY = (wallet: string, game: string, replay: boolean) => `gameday_sim_${replay ? 'replay' : 'live'}_${wallet}_${game}`
const LEDGER = (wallet: string, game: string) => `gameday_chain_${wallet}_${game}`
const CHAIN = process.env.NEXT_PUBLIC_CHAIN !== 'off'
const POLL_MS = 4_000

function read<T extends { v: 1 }>(k: string): T | null {
  try {
    const raw = localStorage.getItem(k)
    const a = raw ? (JSON.parse(raw) as T) : null
    return a?.v === 1 ? a : null
  } catch { return null }
}

const cancelled = (m: string) => (/reject|cancel|denied/i.test(m) ? 'Cancelled in Solflare.' : m)

function simAct(a: Account, fs: FeedSet, ctx: Ctx, x: Action, via: Via): Out {
  switch (x.kind) {
    case 'perp': return placePerp(a, fs, { ...x.order, via })
    case 'close': return closePerp(a, fs, x.result, via, x.share)
    case 'cancelOrder': return { a: cancelOrder(a, x.id), ok: true, message: 'Cancelled' }
    case 'cancelTrigger': return { a: cancelTrigger(a, x.id), ok: true, message: 'Trigger cancelled' }
    case 'tpsl': return { a: setTpSl(a, x.result, x.tp, x.sl), ok: true, message: 'TP / SL set' }
    case 'trigger': return addTrigger(a, fs, { result: x.result, on: x.on, do: x.do, slippage: x.slippage, via })
    case 'lock': return openIsolated(a, fs, x.result, x.side, x.size, x.label, via)
    case 'closeIso': return closeIsolated(a, fs, x.id, via)
    case 'swingBuy': return swingBuy(a, ctx, x.w, x.q, x.side, x.dollars, via)
    case 'swingSell': return swingSell(a, ctx, x.w, x.q, x.side, x.shares, via)
    case 'collect': return { a, ok: true, message: 'Paid out at the end of the window' }
  }
}

export function ExchangeProvider({ children }: { children: ReactNode }) {
  const d = useGame()
  const live = useLive()
  const replay = d.state.meta.mode !== 'live'
  const chain = CHAIN && !replay
  const wallet = live.wallet?.account.address ?? null
  const owner = wallet ?? 'guest'
  const [tick, setTick] = useState(0)
  const [simAcct, setSimAcct] = useState<Account>(() => emptyAccount(d.now))
  const [ledger, setLedger] = useState<Ledger>(emptyLedger)
  const [cg, setCg] = useState<ChainGame | null>(null)
  const [session, setSession] = useState<S.Session | null>(null)
  const [canSession, setCanSession] = useState<boolean | null>(null)
  const [pick, setPick] = useState<Result>('home')
  const [needWallet, setNeedWallet] = useState(false)
  const [toast, setToast] = useState<Exchange['toast']>(null)
  const storeKey = KEY(owner, d.game.id, replay)
  const ledgerKey = LEDGER(owner, d.game.id)
  const loaded = useRef<string | null>(null)
  const acctRef = useRef(simAcct)
  acctRef.current = simAcct

  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 1000); return () => clearInterval(t) }, [])
  useEffect(() => { void S.supported().then(setCanSession) }, [])
  useEffect(() => { setSession(wallet ? S.load(wallet) : null) }, [wallet])
  useEffect(() => {
    loaded.current = storeKey
    setSimAcct(read<Account>(storeKey) ?? emptyAccount(d.now))
    setLedger(read<Ledger>(ledgerKey) ?? emptyLedger())
    // Only on a change of wallet or game: d.now is read once here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeKey, ledgerKey])

  // Chain: read the game's accounts every few seconds, and at once after a trade.
  // The share's Feed too, and only its Swing windows: Swing trades the share, Perps the results.
  const results = useMemo((): Result[] => [...resultsOf(d.game), 'share'], [d.game])
  // One read at a time: a slow devnet must not have every read overtaken by the next and thrown away.
  const reading = useRef<{ key: string; p: Promise<void> } | null>(null)
  const readKey = `${d.game.id}|${wallet ?? ''}`
  const [chainErr, setChainErr] = useState<string | null>(null)
  const refresh = useCallback(async () => {
    if (!chain) return
    if (reading.current?.key === readKey) return reading.current.p
    const p = (async () => {
      try {
        if (typeof window !== 'undefined' && !window.isSecureContext) throw new Error(`This browser turns off the crypto the site needs on ${location.host}. Open it at http://localhost:3100 instead`)
        const next = await readGame(rpc, d.game.id, results, wallet ? address(wallet) : null, undefined, ['share'])
        if (reading.current?.key === readKey) { setCg(next); setChainErr(null) }
      } catch (e) {
        console.warn('devnet read failed', e)
        if (reading.current?.key === readKey) setChainErr(e instanceof Error ? e.message : String(e))
      } finally {
        if (reading.current?.key === readKey) reading.current = null
      }
    })()
    reading.current = { key: readKey, p }
    return p
  }, [chain, d.game.id, results, wallet, readKey])
  useEffect(() => {
    if (!chain) return
    setCg(null)
    setChainErr(null)
    void refresh()
    const t = setInterval(() => { if (document.visibilityState !== 'hidden') void refresh() }, POLL_MS)
    const off = onChainChange(() => void refresh())
    return () => { clearInterval(t); off() }
  }, [chain, refresh])

  const now = replay ? d.now : Math.max(d.now, Date.now() / 1000)
  const venues = useMemo(() => d.state.meta.venues.filter((v) => v !== 'mentioned'), [d.state.meta.venues])
  const simFs = useMemo(() => feeds(d.game, d.markets, d.series, d.events, venues, Math.floor(now), replay),
    // tick re-reads the clock once a second in live mode
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [d.game, d.markets, d.series, d.events, venues, Math.floor(now), replay, tick])
  const fs = useMemo(() => (chain ? chainFeeds(simFs, cg) : simFs), [chain, simFs, cg])
  const ctx = useMemo<Ctx>(() => ({ fs, twap: (r, t) => twapAt(d.game, d.markets, d.series, venues, r, t, fs.now, replay) }), [fs, d.game, d.markets, d.series, venues, replay])
  const sigmas = useMemo(() => new Map([...fs.feeds, fs.share].map((f) => [f.result, sigmaOf(f.line, replay ? 60 : 900)])), [fs, replay])
  const sigma = useCallback((r: Result) => sigmas.get(r) ?? 0.002, [sigmas])
  const acct = useMemo(() => (chain ? chainAccount(cg, fs, ledger) : simAcct), [chain, cg, fs, ledger, simAcct])

  // The simulation's keeper step, once per second of Feed time. A replay sought backwards starts the practice account again.
  useEffect(() => {
    if (chain || loaded.current !== storeKey) return
    setSimAcct((a) => {
      if (fs.now < a.t - 2) {
        const fresh = { ...emptyAccount(fs.now), cash: a.faucets * 1000, faucets: a.faucets }
        return { ...fresh, notes: [{ id: 'back', t: fs.now, text: 'The replay went back, so the practice account started again', tone: 'info' as const }] }
      }
      return fs.now > a.t ? step(a, ctx) : a
    })
  }, [chain, fs, ctx, storeKey])

  useEffect(() => {
    if (chain || loaded.current !== storeKey) return
    try { localStorage.setItem(storeKey, JSON.stringify(simAcct)) } catch { /* full or private */ }
  }, [chain, simAcct, storeKey])
  const saveLedger = (l: Ledger) => { setLedger(l); try { localStorage.setItem(ledgerKey, JSON.stringify(l)) } catch { /* full or private */ } }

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
    const t = setTimeout(() => setToast(null), 5500)
    return () => clearTimeout(t)
  }, [toast])

  const act = useCallback<Exchange['act']>(async (text, risk, x) => {
    if (!live.wallet) { setNeedWallet(true); return { ok: false, message: 'Connect Solflare to trade.' } }
    if (chain) {
      if (!cg) return { ok: false, message: chainErr ? `Can't read devnet: ${chainErr}` : 'Still loading the market. Try again in a moment.' }
      try {
        const canSign = session && !S.refuse(session, risk)
        const r = await runChain({
          cg, fs, wallet: walletSigner(live.wallet),
          session: canSign ? await sessionSigner(session) : null,
          free: health(acct, fs).free,
        }, x)
        if (r.via === 'session' && session) setSession(S.spend(session, risk))
        const l = { ...ledger, n: ledger.n + 1 }
        if (r.cost) l.costs = { ...l.costs, [r.cost.key]: Math.max(0, (l.costs[r.cost.key] ?? 0) + r.cost.dollars) }
        if (r.paid) l.paid = { ...l.paid, [r.paid.key]: (l.paid[r.paid.key] ?? 0) + r.paid.dollars }
        if (r.shares) {
          const o = l.shares?.[r.shares.key] ?? { up: 0, down: 0 }
          l.shares = { ...l.shares, [r.shares.key]: { up: Math.max(0, o.up + r.shares.up), down: Math.max(0, o.down + r.shares.down) } }
        }
        if (r.fill) l.fills = [{ id: r.signature, t: Math.floor(Date.now() / 1000), product: r.fill.product, result: r.fill.result, what: r.fill.what, size: r.fill.size, price: r.fill.price, fee: 0, pnl: null, via: r.via }, ...l.fills].slice(0, 100)
        saveLedger(l)
        setToast({ id: r.signature, text: `${r.message}${r.via === 'session' ? ' · one-tap' : ' · signed in Solflare'}`, tone: 'info', href: `https://explorer.solana.com/tx/${r.signature}?cluster=devnet` })
        void refresh()
        refreshBalances()
        return { ok: true, message: r.message }
      } catch (e) {
        return { ok: false, message: cancelled((e as Error).message) }
      }
    }
    const order = `${text}\n${d.game.id}\n${new Date().toISOString()}`
    let via: Via = 'wallet'
    try {
      if (session && !S.refuse(session, risk)) {
        const r = await S.sign(session, order, risk)
        setSession(r.session)
        via = 'session'
      } else {
        await signMessage(live.wallet, `Momentum Markets order (practice)\n${order}`)
      }
    } catch (e) {
      return { ok: false, message: cancelled((e as Error).message) }
    }
    const r = simAct(acctRef.current, fs, ctx, x, via)
    if (r.ok) {
      acctRef.current = r.a
      setSimAcct(r.a)
      setToast({ id: `run${Date.now()}`, text: `${r.message}${via === 'session' ? ' · one-tap' : ' · signed in Solflare'}`, tone: 'info' })
    }
    return { ok: r.ok, message: r.message }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.wallet, session, d.game.id, chain, cg, chainErr, acct, fs, ctx, ledger, refresh])

  const withWallet = async (f: () => Promise<string>, done: string): Promise<string | null> => {
    if (!live.wallet) { setNeedWallet(true); return 'Connect Solflare first.' }
    try {
      const sig = await f()
      setToast({ id: sig, text: done, tone: 'info', href: `https://explorer.solana.com/tx/${sig}?cluster=devnet` })
      void refresh()
      refreshBalances()
      return null
    } catch (e) { return cancelled((e as Error).message) }
  }

  const value: Exchange = {
    fs, ctx, acct, replay, chain, cg, wallet, session, canSession, pick, setPick, needWallet, setNeedWallet, toast, act, sigma,
    book: (r, size = 0) => (chain ? chainBook(cg, r, null) : perpsBook(fs, r, acct, size)),
    quote: (w) => {
      if (!chain) return swingQuote(ctx, w, sigma(w.result), acct)
      const q = chainQuote(cg, ctx, w, sigma(w.result))
      return !cg && chainErr ? { ...q, reason: `Can't read devnet: ${chainErr}` } : q
    },
    deposit: (n) => withWallet(() => chainDeposit(walletSigner(live.wallet!), n), `Deposited $${n.toLocaleString()}`),
    withdraw: (n) => withWallet(() => chainWithdraw(walletSigner(live.wallet!), n), `Withdrew $${n.toLocaleString()}`),
    faucet: async () => {
      if (!chain) { setSimAcct((a) => faucetOf(a, fs.now).a); return null }
      let got = 0
      return withWallet(async () => { const r = await chainFaucet(walletSigner(live.wallet!)); got = r.dollars; return r.signature }, 'Added test gUSDC to your account').then((e) => {
        if (!e && got > 0) setToast((t) => (t ? { ...t, text: `Added $${got.toLocaleString()} test gUSDC to your account` } : t))
        return e
      })
    },
    startSession: async (l) => {
      if (!live.wallet) { setNeedWallet(true); return 'Connect Solflare first.' }
      const c = live.wallet
      try {
        const s = await S.start(c, l, chain ? (key) => grantSession(walletSigner(c), key) : undefined)
        setSession(s)
        void refresh()
        return null
      } catch (e) { return cancelled((e as Error).message) }
    },
    endSession: async () => { if (wallet) await S.end(wallet); setSession(null) },
  }
  return <Ctx_.Provider value={value}>{children}</Ctx_.Provider>
}

