'use client'

import clsx from 'clsx'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Market } from '@/lib/model/types'
import { cents, count, displayWord, usd } from '@/lib/model/format'
import { MAX_POSITION_USDC, MIN_BUY_USDC, USDC } from '@/lib/amm/config'
import { quoteBuy } from '@/lib/amm/quote'
import { useLive } from '@/lib/client/live'
import { ApiError, call } from '@/lib/client/api'
import { AttestationRequired, buyWord, friendly, loadTicket, Unconfirmed, type Ticket } from '@/lib/client/trade'
import type { AttestationVariant } from '@/lib/client/attestationCopy'
import { Attestation } from './Attestation'
import { WalletPicker } from './Nav'
import { Sheet, Spinner } from './ui'

const PRESETS = [1, 5, 10]
const MIN = Number(MIN_BUY_USDC) / USDC
const MAX = Number(MAX_POSITION_USDC) / USDC

type Frame = (label: string, locked: boolean, body: ReactNode) => ReactNode

/** Buy a word, in a sheet (phones, and any word tapped). */
export function TradeSheet({ market, initialSide, onClose }: { market: Market; initialSide: 'yes' | 'no'; onClose: () => void }) {
  return <TradeForm market={market} initialSide={initialSide} onClose={onClose}
    frame={(label, locked, body) => <Sheet label={label} onClose={onClose} locked={locked}>{body}</Sheet>} />
}

/** Buy a word, drawn in place: the card beside a game. */
export function TradeCard({ market, initialSide = 'yes', header }: { market: Market; initialSide?: 'yes' | 'no'; header?: ReactNode }) {
  return <TradeForm key={market.id} market={market} initialSide={initialSide} header={header} frame={(_l, _k, body) => body} />
}

function TradeForm({ market, initialSide, onClose, frame, header }: {
  market: Market; initialSide: 'yes' | 'no'; onClose?: () => void; frame: Frame; header?: ReactNode
}) {
  const { state, sid, wallet, signedIn, signIn } = useLive()
  const real = state?.meta.mode === 'live'
  const [side, setSide] = useState(initialSide)
  const [amount, setAmount] = useState('5')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ shares: number; payout: number; signature?: string } | null>(null)
  const [picking, setPicking] = useState(false)
  const [attest, setAttest] = useState<AttestationVariant | null>(null)
  const [ticket, setTicket] = useState<Ticket | null>(null)
  const [details, setDetails] = useState(false)

  const word = displayWord(market.title)
  const stake = Number(amount)
  const valid = Number.isFinite(stake) && stake >= MIN && stake <= MAX
  // The pool in `market` keeps moving while the form is open, and so does the quote.
  const quote = useMemo(() => {
    if (!market.amm || !Number.isFinite(stake) || stake <= 0 || stake > MAX) return null
    return quoteBuy(market.amm, side, BigInt(Math.round(stake * USDC)))
  }, [market.amm, side, stake])

  useEffect(() => {
    if (!real || !signedIn || !market.amm) return
    let off = false
    loadTicket(market.amm.marketId, market.amm.wordIndex).then((t) => { if (!off) setTicket(t) }).catch(() => undefined)
    return () => { off = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [real, signedIn, market.id])

  const closed = market.status !== 'open'
  const left = ticket ? Math.max(0, MAX - Number(ticket.spent(side)) / USDC) : MAX
  const overLimit = stake > left

  async function submit() {
    setError(null)
    if (real && !wallet) return setPicking(true)
    setBusy(true)
    try {
      if (!real) {
        const r = await call<{ shares: number }>('/api/replay/trade', {
          method: 'POST', body: { sid, marketId: market.id, side, amountUsd: stake },
        })
        setDone({ shares: r.shares, payout: quote ? Number(quote.payout) / USDC : r.shares })
        return
      }
      // Signing in is its own tap: the next one trades.
      if (!signedIn) { await signIn(); return }
      const gate = await call<{ required: AttestationVariant | null }>(`/api/mentioned/attestations?marketId=${market.amm!.marketId}`)
      if (gate.required) { setAttest(gate.required); return }
      await place()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  async function place() {
    const r = await buyWord(wallet!, market.amm!, side, BigInt(Math.round(stake * USDC)))
    setDone({ shares: Number(r.quote.shares) / USDC, payout: Number(r.quote.payout) / USDC, signature: r.signature })
  }

  function fail(e: unknown) {
    if (e instanceof AttestationRequired || e instanceof Unconfirmed) return setError(e.message)
    if (e instanceof ApiError && e.status === 401) return setError('Your session ended. Sign in again to trade.')
    setError(friendly(e instanceof Error ? e.message : String(e)))
  }

  async function confirmAttestation(): Promise<string | null> {
    const variant = attest
    if (!variant) return null
    try {
      await call('/api/mentioned/attestations', { method: 'POST', body: { marketId: market.amm!.marketId, variant } })
    } catch (e) {
      const required = e instanceof ApiError ? (e.body as { required?: AttestationVariant } | null)?.required : undefined
      if (required) { setAttest(required); return null }
      return e instanceof Error ? e.message : 'Could not save your confirmation'
    }
    setAttest(null)
    setBusy(true)
    try { await place() } catch (e) { fail(e) } finally { setBusy(false) }
    return null
  }

  if (picking) return <WalletPicker onClose={() => setPicking(false)} />
  if (attest) return <Attestation key={attest} variant={attest} onConfirm={confirmAttestation} onCancel={() => setAttest(null)} />

  if (done) {
    return frame('Trade placed', false, (
      <div>
        <p className="text-[15px] text-muted">You’re on {side === 'yes' ? 'Yes' : 'No'} for</p>
        <h2 className="text-[28px] font-medium tracking-tight">{word}</h2>
        <p className="mt-4 text-[15px] text-muted">Pays if it’s {side === 'yes' ? 'said' : 'not said'}</p>
        <p className="text-[40px] font-medium tracking-tight text-up tabular-nums">{usd(done.payout)}</p>
        <p className="mt-2 text-[13px] text-muted">{real ? 'It shows in your positions within a few seconds.' : 'Paper trade. It’s in your positions now.'}</p>
        {done.signature && (
          <a className="mt-2 inline-block text-[13px] text-accent hover:underline" target="_blank" rel="noopener noreferrer"
            href={`https://solscan.io/tx/${done.signature}${process.env.NEXT_PUBLIC_MENTIONED_CLUSTER === 'devnet' ? '?cluster=devnet' : ''}`}>View transaction</a>
        )}
        <button onClick={() => (onClose ? onClose() : setDone(null))} className="pill mt-5 h-12 w-full rounded-[14px] text-[15px] font-medium">{onClose ? 'Done' : 'Buy more'}</button>
      </div>
    ))
  }

  const cta = closed ? 'Trading closed'
    : real && !wallet ? 'Connect wallet'
    : real && !signedIn ? 'Sign in to trade'
    : `Buy ${side === 'yes' ? 'Yes' : 'No'}`
  const needsAmount = !(real && (!wallet || !signedIn))

  return frame(`Trade ${word}`, busy, (
    <div>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {header ?? <>
            <p className="text-[13px] text-muted">Will they say it?</p>
            <h2 className="truncate text-[28px] font-medium tracking-tight">{word}</h2>
          </>}
        </div>
        {onClose && (
          <button onClick={onClose} disabled={busy} aria-label="Close" className="pill -mr-1 flex size-9 shrink-0 items-center justify-center rounded-[10px] text-muted">
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.5} aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        )}
      </div>

      <div role="group" aria-label="Side" className="mt-4 flex items-baseline gap-4">
        {(['yes', 'no'] as const).map((s) => (
          <button key={s} onClick={() => setSide(s)} aria-pressed={side === s}
            className={clsx('text-[24px] tracking-tight tabular-nums transition-colors', side === s ? (s === 'yes' ? 'text-yes' : 'text-no') : 'text-[#a3a3a8] hover:text-second')}>
            {s === 'yes' ? 'Yes' : 'No'} <span className="text-[17px]">{cents(s === 'yes' ? market.yesPrice : market.noPrice)}</span>
          </button>
        ))}
      </div>

      <div className="well mt-3 flex items-center justify-between gap-3 rounded-[16px] px-4 py-4">
        <label htmlFor={`stake-${market.id}`} className="text-[15px] text-second">You pay</label>
        <div className="flex items-baseline justify-end text-[32px] font-medium tracking-tight tabular-nums">
          <span>$</span>
          <input id={`stake-${market.id}`} inputMode="decimal" autoComplete="off" value={amount} disabled={busy}
            onChange={(e) => { if (/^\d{0,4}(\.\d{0,2})?$/.test(e.target.value)) setAmount(e.target.value) }}
            className="bg-transparent text-right outline-none placeholder:text-dim" placeholder="0" style={{ width: `${Math.max(1, amount.length)}ch` }} />
        </div>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2">
        {PRESETS.map((p) => (
          <button key={p} onClick={() => setAmount(String(p))} aria-pressed={amount === String(p)}
            className={clsx('h-10 rounded-[12px] text-[15px] tabular-nums', amount === String(p) ? 'pill-on' : 'pill text-muted')}>${p}</button>
        ))}
      </div>

      <p className="mt-4 flex items-baseline justify-between gap-3 px-1 text-[15px]">
        <span className="text-second">Pays if it’s {side === 'yes' ? 'said' : 'not said'}</span>
        <span className="text-[20px] font-medium text-up tabular-nums">{quote ? usd(Number(quote.payout) / USDC) : '-'}</span>
      </p>
      <button onClick={() => setDetails(!details)} aria-expanded={details} className="mt-1 flex h-10 w-full items-center justify-between px-1 text-[15px] text-second">
        Details
        <svg viewBox="0 0 24 24" className={clsx('size-4 transition-transform', details && 'rotate-180')} fill="none" stroke="currentColor" strokeWidth={2} aria-hidden><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {details && (
        <dl className="space-y-1.5 px-1 pb-2 text-[13px]">
          <Row label="You pay, fee included">{quote ? usd(Number(quote.total) / USDC) : '-'}</Row>
          <Row label="Shares">{quote ? count(Number(quote.shares) / USDC) : '-'}</Row>
          <Row label="Price after your trade">{quote ? `${cents(quote.priceBefore)} to ${cents(quote.priceAfter)}` : '-'}</Row>
        </dl>
      )}

      {error && <p role="alert" className="mt-2 text-[13px] text-down">{error}</p>}
      <button onClick={() => void submit()} disabled={busy || closed || (needsAmount && (!valid || !quote || overLimit))}
        className="pill-accent mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-[14px] text-[16px] font-medium disabled:opacity-50">
        {busy && <Spinner />}{busy ? (real ? 'Waiting for your wallet' : 'Placing') : cta}
      </button>
      <p className="mt-2.5 text-center text-[12px] text-dim">
        {overLimit && ticket ? `You can add up to ${usd(left)} on this side.` : `$${MIN.toFixed(2)} to $${MAX} per word and side.`}
        {!real && ' Paper trade, no money moves.'}
      </p>
    </div>
  ))
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="font-medium tabular-nums">{children}</dd>
    </div>
  )
}
