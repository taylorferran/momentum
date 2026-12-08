// What the fee relay lets Kora pay for: trading, and the accounts trading opens, never an
// account or a transfer of the sender's own. No network: the rent check isn't run here.

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction,
  pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Blockhash, type Instruction,
} from '@solana/kit'
import { inspect } from '../lib/server/relay'
import { createAccountIx, createAtaIx, PDAS, RELAYER, transferSolIx } from '../lib/chain/programs'
import { createTraderIx, faucetIxs } from '../lib/chain/game'

const WALLET = address('7QZVga5Yvkdso6k3PoNt2tpEMbe3yv2x8Ufne1TdewQN')
const OTHER = address('9vjBtggbHp2vHpddpsM3ZfXUYUgaHeKhD38j5sUoLvhZ')
const OTHER_MINT = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')

const wire = (ixs: Instruction[]) => getBase64EncodedWireTransaction(compileTransaction(pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayer(RELAYER, m),
  (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '11111111111111111111111111111111' as Blockhash, lastValidBlockHeight: 1n }, m),
  (m) => appendTransactionMessageInstructions(ixs, m),
)))

test('the relay passes trading and refuses the fee payer funding the sender', async () => {
  const trader = await PDAS.trader(WALLET, 0, 0)

  const open = inspect(wire([await createTraderIx(WALLET, RELAYER, trader), ...(await faucetIxs(WALLET, RELAYER))]))!
  assert.equal(open.refused, null)
  assert.equal(open.funds, true, 'opening accounts is measured against the rent budget')
  assert.equal(open.signer, WALLET)
  assert.equal(open.payer, RELAYER)

  const own = inspect(wire([createAccountIx(RELAYER, OTHER, 60_000_000n, 0, address('11111111111111111111111111111111'))]))!
  assert.ok(own.refused, 'an account of the sender’s own, funded by the fee payer')
  assert.ok(inspect(wire([transferSolIx(RELAYER, OTHER, 1_000n)]))!.refused, 'a transfer out of the fee payer')
  assert.ok(inspect(wire([await createAtaIx(RELAYER, WALLET, OTHER_MINT)]))!.refused, 'a token account for another mint')
  assert.equal(inspect(wire([await createAtaIx(RELAYER, WALLET)]))!.refused, null, 'a gUSDC token account is fine')
  // The wallet paying its own way may do as it likes.
  assert.equal(inspect(wire([transferSolIx(WALLET, OTHER, 1_000n)]))!.refused, null)
  assert.equal(inspect(wire([transferSolIx(WALLET, OTHER, 1_000n)]))!.funds, false)

  assert.equal(inspect('not a transaction'), null)
})
