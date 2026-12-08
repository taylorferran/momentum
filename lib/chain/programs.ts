// The four Momentum programs on devnet (contracts/deployments.md): ids, coders,
// PDAs, and an instruction builder that fills in every account the IDL can work
// out (fixed addresses and PDAs) so callers pass only the rest. Client-safe.

import {
  AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction,
} from '@solana/kit'
import gusdcIdl from '../../contracts/idl/gusdc.json'
import feedIdl from '../../contracts/idl/feed.json'
import swingIdl from '../../contracts/idl/swing.json'
import perpsIdl from '../../contracts/idl/perps.json'
import { Coder, type Idl } from './codec'

export const PROGRAMS = {
  gusdc: address('84RWTE3Xw1a8LCrPwKzzbWAR4adJc6tKqw8uDRdFTRd5'),
  feed: address('Pui25hqNnTZ8sdGA6GBw11665xsv5YSo9nWowdRJvoq'),
  swing: address('H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT'),
  perps: address('CCPm6x1yEfSi3GWrwXVJr81K68BdXoE7yh2b3hpVBgwg'),
} as const
export type ProgramName = keyof typeof PROGRAMS

export const CODERS: Record<ProgramName, Coder> = {
  gusdc: new Coder(gusdcIdl as unknown as Idl),
  feed: new Coder(feedIdl as unknown as Idl),
  swing: new Coder(swingIdl as unknown as Idl),
  perps: new Coder(perpsIdl as unknown as Idl),
}

export const SYSTEM = address('11111111111111111111111111111111')
export const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
export const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')

/** The gUSDC mint (PDA `["mint"]` of gusdc): 6 decimals. */
export const GUSDC_MINT = address('N1UUNHj9jisdvfMUjmDvCuYtmNyAj6raUKzgYnLeFrG')
/**
 * The relay key (Kora's fee payer). Perps and Swing take an order that takes liquidity only
 * with this key's signature among its accounts, so every one passes through /api/relay,
 * which holds it for the speed bump before Kora signs (`RELAYER` in the programs).
 */
export const RELAYER = address('4BaPFEgJ6iL6cu5UvAYa9Cg89ySZXGF7QAT29vCGbu9G')
export const USD = 1_000_000

/** Units the programs use (contracts/README.md, docs/contracts.md). */
export const UNITS = {
  /** Perps prices: parts per million of $1; a tick is 0.1¢. */
  ppm: 1_000_000,
  tick: 1_000,
  /** Perps size: a lot is 0.01 contract. */
  lotsPerContract: 100,
  /** Swing: one share is 1e6 base units of its Up or Down mint. */
  share: 1_000_000,
  /** Book account sizes. */
  perpsBookLen: 32_840,
  swingBookLen: 8_264,
}

/** The Feed's outcome byte: the three results, and 3 for the share (the game's one number, which Swing trades). */
export const OUTCOME = { home: 0, away: 1, draw: 2, share: 3 } as const

const enc = getAddressEncoder()
const text = (s: string) => new TextEncoder().encode(s)
export const u8 = (n: number) => Uint8Array.of(n)
export const i64le = (n: number | bigint) => {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigInt64(0, BigInt(n), true)
  return b
}

export async function pda(program: Address, seeds: (Uint8Array | string | Address)[]): Promise<Address> {
  const bytes = seeds.map((s) => (s instanceof Uint8Array ? s : s.length >= 32 && s.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(s) ? enc.encode(s as Address) : text(s)))
  const [a] = await getProgramDerivedAddress({ programAddress: program, seeds: bytes })
  return a
}

/** sha256(game_id)[..16]: the Feed's game key. */
export async function gameHash(gameId: string): Promise<Uint8Array> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', text(gameId)))
  return h.slice(0, 16)
}

export const PDAS = {
  feed: async (gameId: string, outcome: number) => pda(PROGRAMS.feed, ['feed', await gameHash(gameId), u8(outcome)]),
  perpsMarket: (feed: Address) => pda(PROGRAMS.perps, ['market', feed]),
  splines: (market: Address) => pda(PROGRAMS.perps, ['splines', market]),
  trader: (authority: Address, portfolio: number, sub: number) => pda(PROGRAMS.perps, ['trader', authority, u8(portfolio), u8(sub)]),
  perpsConfig: () => pda(PROGRAMS.perps, ['config']),
  perpsVault: () => pda(PROGRAMS.perps, ['vault']),
  swingConfig: () => pda(PROGRAMS.swing, ['config']),
  swingMarket: (feed: Address, startTs: number) => pda(PROGRAMS.swing, ['market', feed, i64le(startTs)]),
  swingBalance: (market: Address, owner: Address) => pda(PROGRAMS.swing, ['balance', market, owner]),
  feedConfig: () => pda(PROGRAMS.feed, ['config']),
  gusdcConfig: () => pda(PROGRAMS.gusdc, ['config']),
  claim: (user: Address) => pda(PROGRAMS.gusdc, ['claim', user]),
}

export const ata = (owner: Address, mint: Address = GUSDC_MINT) => pda(ATA_PROGRAM, [owner, TOKEN, mint])

export interface Remaining { address: Address; writable?: boolean; signer?: boolean }

/** The relay's co-signature, as the last remaining account of a taker order. */
export const RELAY_SIGNER: Remaining = { address: RELAYER, signer: true }

/**
 * One instruction of a program. Accounts the IDL fixes (program ids, constant
 * and account-seeded PDAs) are filled in; pass every other account by name.
 */
export async function ix(program: ProgramName, name: string, accounts: Record<string, Address>, args: Record<string, unknown> = {}, remaining: Remaining[] = []): Promise<Instruction> {
  const coder = CODERS[program]
  const def = coder.instruction(name)
  const resolved: Record<string, Address> = { ...accounts }
  for (const a of def.accounts) {
    if (resolved[a.name]) continue
    if (a.address) { resolved[a.name] = address(a.address); continue }
    if (a.pda) {
      const seeds: Uint8Array[] = []
      for (const s of a.pda.seeds) {
        if (s.kind === 'const') seeds.push(Uint8Array.from(s.value))
        else if (s.kind === 'account') {
          const v = resolved[s.path]
          if (!v) throw new Error(`${program}.${name}: pass ${s.path} (needed for ${a.name})`)
          seeds.push(enc.encode(v) as Uint8Array)
        } else {
          const at = def.args.find((x) => x.name === s.path)
          if (!at) throw new Error(`${program}.${name}: no arg ${s.path}`)
          seeds.push(coder.encodeType(at.type, args[s.path]))
        }
      }
      const [p] = await getProgramDerivedAddress({ programAddress: PROGRAMS[program], seeds })
      resolved[a.name] = p
      continue
    }
    throw new Error(`${program}.${name}: pass account ${a.name}`)
  }
  const role = (w?: boolean, s?: boolean) => (w ? (s ? AccountRole.WRITABLE_SIGNER : AccountRole.WRITABLE) : s ? AccountRole.READONLY_SIGNER : AccountRole.READONLY)
  return {
    programAddress: PROGRAMS[program],
    accounts: [
      ...def.accounts.map((a) => ({ address: resolved[a.name]!, role: role(a.writable, a.signer) })),
      ...remaining.map((r) => ({ address: r.address, role: role(r.writable, r.signer) })),
    ],
    data: coder.encodeIx(name, args),
  }
}

// --- System and token instructions ------------------------------------------------

const le64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b }
const cat = (...p: Uint8Array[]) => { const out = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of p) { out.set(x, o); o += x.length } return out }

export function createAccountIx(from: Address, to: Address, lamports: bigint, space: number, owner: Address): Instruction {
  return {
    programAddress: SYSTEM,
    accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE_SIGNER }],
    data: cat(Uint8Array.of(0, 0, 0, 0), le64(lamports), le64(BigInt(space)), enc.encode(owner) as Uint8Array),
  }
}

export function transferSolIx(from: Address, to: Address, lamports: bigint): Instruction {
  return {
    programAddress: SYSTEM,
    accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }],
    data: cat(Uint8Array.of(2, 0, 0, 0), le64(lamports)),
  }
}

/** Create an associated token account if it isn't there yet. */
export async function createAtaIx(payer: Address, owner: Address, mint: Address = GUSDC_MINT): Promise<Instruction> {
  return {
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: await ata(owner, mint), role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: TOKEN, role: AccountRole.READONLY },
    ],
    data: Uint8Array.of(1),
  }
}
