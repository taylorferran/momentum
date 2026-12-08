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
  addTrigger, cancelOrder, cancelTrigger, closeIsolated, closePerp, emptyAccount, faucet as faucetOf, feedOf, health, perpsBook, placePerp,
  setTpSl, step, swingBuy, swingQuote, swingSell, type Account, type Ctx, type Quote, type Via, type Window,
} from '@/lib/sim/exchange'
import type { Book } from '@/lib/sim/book'
import { clockDrift, driftOf, scoreAt } from '@/lib/sim/drift'
import { readGame, type ChainGame } from '@/lib/chain/game'
import { onSigned } from '@/lib/chain/send'
import { splineRates } from '@/lib/chain/accounts'
import { ARM_S, triggerRates, type Rates } from '@/lib/sim/premium'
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
  /** What arming an event trigger costs on a result's market (micro-dollars per contract per minute), null if nobody arms them. */
  rates(r: Result): Rates | null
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
  /** `sending`: a transaction is out and its result will replace this one. */
  toast: { id: string; text: string; tone: 'up' | 'down' | 'info'; href?: string; sending?: boolean } | null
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

const cancelled = (m: string) => (/reject|cancel|denied/i.test(m) ? 'Cancelled in your wallet.' : m)

function simAct(a: Account, fs: FeedSet, ctx: Ctx, x: Action, via: Via): Out {
  switch (x.kind) {
    case 'perp': return placePerp(a, fs, { ...x.order, via })
    case 'close': return closePerp(a, fs, x.result, via, x.share)
    case 'cancelOrder': return { a: cancelOrder(a, x.id), ok: true, message: 'Cancelled' }
    case 'cancelTrigger': return { a: cancelTrigger(a, x.id), ok: true, message: 'Trigger cancelled' }
    case 'tpsl': return { a: setTpSl(a, x.result, x.tp, x.sl), ok: true, message: 'TP / SL set' }
    case 'trigger': return addTrigger(a, fs, { result: x.result, on: x.on, do: x.do, slippage: x.slippage, via, premium: x.premium ?? 0 })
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
  // Keyed on the list, not the game: the game object changes with every clock tick, and a new
  // list would restart the read loop and blank the chain state each time.
  const resKey = resultsOf(d.game).join(',')
  const results = useMemo((): Result[] => [...(resKey.split(',') as Result[]), 'share'], [resKey])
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
  const venues = d.state.meta.venues
  // No freshness rule here: a browser's clock can be off by more than its 20 s. Live, the
  // devnet Feed (laid over this one) is the oracle's, which the program held to the rule.
  const simFs = useMemo(() => feeds(d.game, d.markets, d.series, d.events, venues, Math.floor(now), replay, false),
    // tick re-reads the clock once a second in live mode
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [d.game, d.markets, d.series, d.events, venues, Math.floor(now), replay, tick])
  const fs = useMemo(() => (chain ? chainFeeds(simFs, cg) : simFs), [chain, simFs, cg])
  // The clock's drift for a window is worked out once, as the bot does when it records the price to beat.
  const drifts = useRef(new Map<string, number>())
  const ctx = useMemo<Ctx>(() => {
    const twap = (r: Result, t: number) => twapAt(d.game, d.markets, d.series, venues, r, t, fs.now, replay)
    const drift = (r: Result, t: number) => {
      const k = `${d.game.id}:${r}:${t}`
      let v = drifts.current.get(k)
      if (v === undefined) {
        // The game as it stood at t: the scoreboard is now, so the clock is wound back and the score taken from the plays.
        const p = (x: Result) => twap(x, t) ?? undefined
        const past = { backS: Math.max(0, fs.now - t), score: scoreAt(d.game, fs.plays, t) }
        v = driftOf(clockDrift(d.game, { home: p('home'), away: p('away'), draw: p('draw') }, fs.windowS, fs.now * 1000, past), r)
        if (drifts.current.size > 500) drifts.current.clear()
        drifts.current.set(k, v)
      }
      return v
    }
    return { fs, twap, drift }
  }, [fs, d.game, d.markets, d.series, venues, replay])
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

  // What happened to each event trigger, told from two reads of the account: gone with the
  // position moved is a fill; gone after its 15 minutes, lapsed; still armed but waiting on a
  // later play than before, missed (nothing to fill against at the score; it waits for the next).
  const prevCg = useRef<ChainGame | null>(null)
  useEffect(() => {
    const before = prevCg.current
    prevCg.current = cg
    const was = before?.holder?.cross.acct, is = cg?.holder?.cross.acct
    if (!chain || !was || !is || before?.holder?.wallet !== cg?.holder?.wallet) return
    const t = Math.floor(Date.now() / 1000)
    const name = (m: string) => cg!.sides.find((x) => x.addrs.market === m)?.addrs.result
    const lots = (acc: typeof is, m: string) => acc.positions.find((x) => x.market === m)?.lots ?? 0n
    const out: { text: string; tone: 'up' | 'down' | 'info' }[] = []
    for (const c of was.conditionals) {
      if (!c.active || c.trigger < 3) continue
      const r = name(c.market)
      const label = r ? (feedOf(fs, r)?.short ?? r) : 'a market'
      const now_ = is.conditionals.find((x) => x.id === c.id && x.active)
      if (now_) {
        if (now_.play_seq_at > c.play_seq_at) out.push({ text: `Trigger on ${label} missed at the score: nothing to fill against. It stays armed for the next play.`, tone: 'down' })
        continue
      }
      const moved = Number(lots(is, c.market) - lots(was, c.market)) / 100
      if (moved !== 0) out.push({ text: `Trigger filled: ${moved > 0 ? 'bought' : 'sold'} ${Math.abs(moved).toLocaleString()} ${label}`, tone: 'up' })
      else if (t >= c.trigger_price_ppm + ARM_S) out.push({ text: `Trigger on ${label} lapsed: no score in its 15 minutes`, tone: 'info' })
      else out.push({ text: `Trigger on ${label} cancelled`, tone: 'info' })
    }
    if (!out.length) return
    setLedger((l) => {
      let n = l.n
      const notes = [...out.map((o) => ({ id: `trig${++n}`, t, ...o })), ...l.notes].slice(0, 50)
      const next = { ...l, n, notes }
      try { localStorage.setItem(ledgerKey, JSON.stringify(next)) } catch { /* full or private */ }
      return next
    })
    // fs is read for labels only; the comparison is between reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cg, chain, ledgerKey])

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
    // A sending toast waits for its result (or a failure clears it), but never sticks for good.
    const t = setTimeout(() => setToast(null), toast.sending ? 60_000 : 5500)
    return () => clearTimeout(t)
  }, [toast])
  // Every transaction this page signs says so the moment it goes out, whatever sent it.
  useEffect(() => onSigned(() => setToast({ id: `send${Date.now()}`, text: 'Sending transaction…', tone: 'info', sending: true })), [])
  const dropSending = () => setToast((t) => (t?.sending ? null : t))

  const act = useCallback<Exchange['act']>(async (text, risk, x) => {
    if (!live.wallet) { setNeedWallet(true); return { ok: false, message: 'Connect a wallet to trade.' } }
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
        setToast({ id: r.signature, text: `${r.message}${r.via === 'session' ? ' · one-tap' : ' · signed in your wallet'}`, tone: 'info', href: `https://explorer.solana.com/tx/${r.signature}?cluster=devnet` })
        void refresh()
        refreshBalances()
        return { ok: true, message: r.message }
      } catch (e) {
        dropSending()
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
      setToast({ id: `run${Date.now()}`, text: `${r.message}${via === 'session' ? ' · one-tap' : ' · signed in your wallet'}`, tone: 'info' })
    }
    return { ok: r.ok, message: r.message }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.wallet, session, d.game.id, chain, cg, chainErr, acct, fs, ctx, ledger, refresh])

  const withWallet = async (f: () => Promise<string>, done: string): Promise<string | null> => {
    if (!live.wallet) { setNeedWallet(true); return 'Connect a wallet first.' }
    try {
      const sig = await f()
      setToast({ id: sig, text: done, tone: 'info', href: `https://explorer.solana.com/tx/${sig}?cluster=devnet` })
      void refresh()
      refreshBalances()
      return null
    } catch (e) { dropSending(); return cancelled((e as Error).message) }
  }

  const value: Exchange = {
    fs, ctx, acct, replay, chain, cg, wallet, session, canSession, pick, setPick, needWallet, setNeedWallet, toast, act, sigma,
    book: (r, size = 0) => (chain ? chainBook(cg, r, null) : perpsBook(fs, r, acct, size)),
    rates: (r) => {
      if (chain) {
        const sp = cg?.sides.find((x) => x.addrs.result === r)?.splines?.splines.find((x) => x.active === 1 && splineRates(x))
        return sp ? splineRates(sp) : null
      }
      const p = (x: Result) => feedOf(fs, x)?.price ?? null
      const home = p('home'), away = p('away'), draw = p('draw')
      if (home === null || away === null) return null
      const sum = home + away + (draw ?? 0)
      return triggerRates(d.game, { home: home / sum, away: away / sum, draw: (draw ?? 0) / sum }, r)
    },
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
      if (!live.wallet) { setNeedWallet(true); return 'Connect a wallet first.' }
      const c = live.wallet
      try {
        const s = await S.start(c, l, chain ? (key) => grantSession(walletSigner(c), key) : undefined)
        setSession(s)
        setToast((t) => (t?.sending ? { id: `granted${Date.now()}`, text: 'One-tap is on', tone: 'info' } : t))
        void refresh()
        return null
      } catch (e) { dropSending(); return cancelled((e as Error).message) }
    },
    endSession: async () => { if (wallet) await S.end(wallet); setSession(null) },
  }
  return <Ctx_.Provider value={value}>{children}</Ctx_.Provider>
}

