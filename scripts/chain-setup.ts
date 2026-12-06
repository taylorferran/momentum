// Initialise the devnet programs once, and hand out gUSDC. Safe to run again:
// every step checks the chain first and skips what is already there.
//
//   pnpm chain:setup                       configs, keys, house and backstop accounts
//   pnpm chain:mint <wallet> [dollars]     mint gUSDC (and 0.5 devnet SOL for fees) to a wallet
//
// Keys: the admin is the Solana CLI wallet (the deployer). The oracle, keeper,
// house and relayer (Kora's fee payer, `pnpm kora`) keys are made on first run in
// ~/.config/gameday (outside the repo).

import { address, type Address } from '@solana/kit'
import { adminKey, roleKey, KEY_DIR, type Key } from '../bot/keys'
import { ata, createAtaIx, GUSDC_MINT, ix, PDAS, transferSolIx, USD } from '../lib/chain/programs'
import { decode } from '../lib/chain/accounts'
import { DEVNET_RPC, DEVNET_RPC_2, endpoints, Rpc, send, tokenAmount } from '../lib/chain/send'

const rpc = new Rpc(endpoints(process.env.DEVNET_RPC_URL, [DEVNET_RPC, DEVNET_RPC_2]))
const SOL = 1_000_000_000n

/** House liquidity: the perps house trader's collateral and what its wallet keeps for Swing quotes. */
const HOUSE = { mint: 1_000_000, perps: 200_000, backstop: 50_000 }
/** Portfolios: the house quotes from portfolio 1, the backstop is portfolio 9 (docs/contracts.md §8). */
/** The faucet's daily test dollars per wallet: enough to try Perps at size. */
const FAUCET = 1_000
const PORTFOLIO = { house: 1, backstop: 9 }

async function exists(a: Address) { return (await rpc.account(a)) !== null }
const step = (s: string) => console.log(`  ${s}`)

async function topUp(admin: Key, to: Address, sol: bigint) {
  const have = await rpc.lamports(to)
  if (have >= sol / 2n) return step(`${to} has ${Number(have) / 1e9} SOL`)
  await send(rpc, [transferSolIx(admin.address, to, sol - have)], admin)
  step(`sent ${Number(sol - have) / 1e9} SOL to ${to}`)
}

async function setup() {
  const admin = await adminKey()
  const [oracle, keeper, house, relayer] = await Promise.all([roleKey('oracle', true), roleKey('keeper', true), roleKey('house', true), roleKey('relayer', true)])
  console.log(`admin ${admin.address}\noracle ${oracle.address}\nkeeper ${keeper.address}\nhouse ${house.address}\nrelayer ${relayer.address}\nkeys in ${KEY_DIR}\n`)

  console.log('SOL for fees and rent')
  await topUp(admin, oracle.address, 1n * SOL)
  await topUp(admin, keeper.address, 4n * SOL)
  await topUp(admin, house.address, 1n * SOL)
  // Kora pays every trader's fees and the rent of the accounts they open (about 0.03 SOL a trader).
  await topUp(admin, relayer.address, 2n * SOL)

  console.log('gUSDC')
  const gcfg = await PDAS.gusdcConfig()
  if (!(await exists(gcfg))) { await send(rpc, [await ix('gusdc', 'initialize', { admin: admin.address })], admin); step('initialised') } else step('already initialised')
  const gc = decode.gusdcConfig(await rpc.account(gcfg))
  if (gc && gc.faucet_amount !== BigInt(FAUCET * USD)) {
    await send(rpc, [await ix('gusdc', 'set_faucet_amount', { admin: admin.address }, { amount: BigInt(FAUCET * USD) })], admin)
    step(`faucet ${FAUCET.toLocaleString()} gUSDC a day`)
  }
  const treasury = await ata(admin.address)
  if (!(await exists(treasury))) { await send(rpc, [await createAtaIx(admin.address, admin.address)], admin); step(`treasury ${treasury}`) }

  console.log('Feed')
  if (!(await exists(await PDAS.feedConfig()))) { await send(rpc, [await ix('feed', 'init_config', { admin: admin.address }, { oracle: oracle.address })], admin); step('initialised') } else step('already initialised')

  console.log('Swing')
  if (!(await exists(await PDAS.swingConfig()))) {
    await send(rpc, [await ix('swing', 'init_config', { admin: admin.address, mint: GUSDC_MINT, treasury }, { keeper: keeper.address, resolver: oracle.address, fee_rate_bps: 500, window_s: 300 })], admin)
    step('initialised')
  } else step('already initialised')

  console.log('Perps')
  const backstop = await PDAS.trader(house.address, PORTFOLIO.backstop, 0)
  const houseTrader = await PDAS.trader(house.address, PORTFOLIO.house, 0)
  for (const [t, p] of [[backstop, PORTFOLIO.backstop], [houseTrader, PORTFOLIO.house]] as const) {
    if (!(await exists(t))) { await send(rpc, [await ix('perps', 'create_trader', { authority: house.address, payer: house.address, trader: t }, { portfolio: p, subaccount: 0 })], house); step(`trader ${t} (portfolio ${p})`) }
  }
  if (!(await exists(await PDAS.perpsConfig()))) {
    await send(rpc, [await ix('perps', 'init_config', { admin: admin.address, mint: GUSDC_MINT, treasury }, { keeper: keeper.address, backstop })], admin)
    step('initialised')
  } else step('already initialised')

  console.log('House liquidity')
  const houseUsdc = await ata(house.address)
  if (!(await exists(houseUsdc))) await send(rpc, [await createAtaIx(admin.address, house.address)], admin)
  const t = decode.trader(await rpc.account(houseTrader))
  const b = decode.trader(await rpc.account(backstop))
  if ((t?.collateral ?? 0n) === 0n && (b?.collateral ?? 0n) === 0n) {
    await send(rpc, [await ix('gusdc', 'mint_to', { admin: admin.address, mint: GUSDC_MINT, to: houseUsdc }, { amount: BigInt(HOUSE.mint * USD) })], admin)
    step(`minted ${HOUSE.mint.toLocaleString()} gUSDC to the house`)
    const vault = await PDAS.perpsVault()
    await send(rpc, [
      await ix('perps', 'deposit', { authority: house.address, trader: houseTrader, vault, user_usdc: houseUsdc }, { amount: BigInt(HOUSE.perps * USD) }),
      await ix('perps', 'deposit', { authority: house.address, trader: backstop, vault, user_usdc: houseUsdc }, { amount: BigInt(HOUSE.backstop * USD) }),
    ], house)
    step(`deposited ${HOUSE.perps.toLocaleString()} (house) and ${HOUSE.backstop.toLocaleString()} (backstop)`)
  } else step(`house collateral ${Number(t?.collateral ?? 0n) / USD}, backstop ${Number(b?.collateral ?? 0n) / USD}`)
  step(`house wallet holds ${Number(tokenAmount(await rpc.account(houseUsdc))) / USD} gUSDC for Swing quotes`)

  console.log('\nDone. Addresses:')
  console.log(JSON.stringify({ treasury, backstop, houseTrader, houseUsdc, perpsVault: await PDAS.perpsVault() }, null, 2))
}

async function mint(to: string, dollars: number) {
  const admin = await adminKey()
  const wallet = address(to)
  const dest = await ata(wallet)
  await send(rpc, [
    await createAtaIx(admin.address, wallet),
    await ix('gusdc', 'mint_to', { admin: admin.address, mint: GUSDC_MINT, to: dest }, { amount: BigInt(Math.round(dollars * USD)) }),
  ], admin)
  console.log(`minted ${dollars.toLocaleString()} gUSDC to ${wallet} (token account ${dest})`)
  if ((await rpc.lamports(wallet)) < SOL / 10n) { await send(rpc, [transferSolIx(admin.address, wallet, SOL / 2n)], admin); console.log('sent 0.5 devnet SOL for fees') }
  console.log(`balance ${Number(tokenAmount(await rpc.account(dest))) / USD} gUSDC`)
}

const [cmd, a, b] = process.argv.slice(2)
const run = cmd === 'mint' && a ? mint(a, Number(b ?? 10_000)) : setup()
run.then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
