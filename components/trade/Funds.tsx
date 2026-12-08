'use client'

// One balance for the whole site, opened from the top bar on any page. Everything
// trades from the trading account: Swing and Perps are paid from it and paid back
// into it, and decided Swing windows pay out on their own. This sheet only moves
// gUSDC between the wallet and the account, and hands out the faucet's test dollars
// straight into the account. Fees are paid by Momentum's relay, so no SOL is needed.

import clsx from 'clsx'
import { useState } from 'react'
import { useLive } from '@/lib/client/live'
import { chainChanged, explorer, useBalances, walletSigner } from '@/lib/client/chain'
import { money } from '@/lib/sim/exchange'
import { Sheet } from '../ui'
import { deposit, faucet, withdraw } from './chainActions'

export type FundsMode = 'deposit' | 'withdraw'

const cancelled = (m: string) => (/reject|cancel|denied/i.test(m) ? 'Cancelled in your wallet.' : m)

export function FundsSheet({ onClose, start = 'deposit' }: { onClose: () => void; start?: FundsMode }) {
  const { wallet } = useLive()
  const b = useBalances(wallet?.account.address ?? null)
  const [mode, setMode] = useState<FundsMode>(start)
  const [amount, setAmount] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ text: string; sig: string } | null>(null)
  const n = Number(amount) || 0
  const max = b ? (mode === 'deposit' ? b.cash : b.trading) : 0

  const run = async (what: string, f: () => Promise<{ sig: string; text: string }>) => {
    if (!wallet) return
    setBusy(what); setError(null); setDone(null)
    try {
      setDone(await f())
      setAmount('')
      chainChanged()
    } catch (e) { setError(cancelled((e as Error).message)) }
    setBusy(null)
  }

  return (
    <Sheet label="Balance" onClose={onClose} locked={busy !== null}>
      <p className="text-[13px] text-muted">Balance</p>
      <p className="text-[34px] font-semibold leading-tight tracking-tight tabular-nums">{b ? money(b.portfolio) : '-'}</p>
      <p className="mt-1 text-[15px] text-second">Everything you trade with, on Swing and Perps. Winnings land here on their own.</p>

      <button disabled={!wallet || busy !== null}
        onClick={() => wallet && void run('faucet', async () => {
          const r = await faucet(walletSigner(wallet))
          return { sig: r.signature, text: r.dollars > 0 ? `Added ${money(r.dollars)} test gUSDC` : 'Added test gUSDC to your wallet' }
        })}
        className="pill-accent mt-4 h-12 w-full rounded-[14px] text-[16px] font-medium disabled:opacity-60">
        {busy === 'faucet' ? 'Check your wallet' : 'Get test gUSDC'}
      </button>
      <p className="mt-1.5 text-center text-[12px] text-dim">Once a day. gUSDC is a test dollar, worth nothing.</p>

      <div role="tablist" aria-label="Move money" className="mt-5 grid grid-cols-2 gap-2 border-t border-line pt-4">
        {(['deposit', 'withdraw'] as const).map((m) => (
          <button key={m} role="tab" aria-selected={mode === m} onClick={() => { setMode(m); setAmount(''); setError(null) }}
            className={clsx('h-10 rounded-full text-[14px] font-medium capitalize', mode === m ? 'pill-on' : 'pill')}>{m}</button>
        ))}
      </div>

      <form className="mt-3" onSubmit={(e) => {
        e.preventDefault()
        if (!wallet || !(n > 0)) return
        void run('move', async () => mode === 'deposit'
          ? { sig: await deposit(walletSigner(wallet), n), text: `Deposited ${money(n)}` }
          : { sig: await withdraw(walletSigner(wallet), n), text: `Withdrew ${money(n)} to your wallet` })
      }}>
        <div className="flex gap-2">
          <label className="well flex h-12 min-w-0 flex-1 items-center rounded-[12px] px-3">
            <span className="text-dim">$</span>
            <input aria-label={`Amount to ${mode}`} inputMode="decimal" placeholder="0" value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
              className="min-w-0 flex-1 bg-transparent px-1 text-[17px] tabular-nums outline-none" />
          </label>
          <button type="button" onClick={() => setAmount(String(Math.floor(max * 100) / 100))} className="pill h-12 rounded-[12px] px-4 text-[14px] font-medium">Max</button>
        </div>
        <p className="mt-1.5 text-[12px] text-dim">
          {mode === 'deposit' ? `Your wallet holds ${b ? money(b.cash) : '-'} gUSDC.` : `Money held as margin on open positions stays in the account.`}
        </p>
        <button disabled={!wallet || busy !== null || !(n > 0)} className="pill mt-3 h-12 w-full rounded-[14px] text-[16px] font-medium disabled:opacity-60">
          {busy === 'move' ? 'Check your wallet' : mode === 'deposit' ? 'Deposit from wallet' : 'Withdraw to wallet'}
        </button>
      </form>

      {error && <p role="alert" className="mt-3 text-[14px] text-down">{error}</p>}
      {done && (
        <p role="status" className="mt-3 text-[14px] text-up">
          {done.text}. <a href={explorer(done.sig)} target="_blank" rel="noreferrer" className="text-accent">View on Solana Explorer</a>
        </p>
      )}
    </Sheet>
  )
}
