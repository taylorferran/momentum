// Mentioned's Yes/No program, the parts a buy needs: account decode, PDAs and
// the buy instruction. Client-safe.

import {
  address as toAddress,
  type Address,
  type Instruction,
  type AccountMeta,
  AccountRole,
  getAddressEncoder,
  getProgramDerivedAddress,
} from '@solana/kit'
import { PAID_PROGRAM_ID, PAID_USDC_MINT } from './config'

export const PROGRAM_ID = toAddress(PAID_PROGRAM_ID)
export const USDC_MINT = toAddress(PAID_USDC_MINT)
const TOKEN_PROGRAM = toAddress('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const SYSTEM_PROGRAM = toAddress('11111111111111111111111111111111')
const ASSOCIATED_TOKEN_PROGRAM = toAddress('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')

const DISC_BUY = new Uint8Array([102, 6, 61, 18, 1, 218, 235, 234])
const DISC_MARKET = new Uint8Array([201, 78, 187, 225, 240, 198, 201, 251])

export enum MarketStatus {
  Open = 0,
  Paused = 1,
  Resolved = 2,
}

export interface WordState {
  wordIndex: number
  label: string
  yesMint: Address
  noMint: Address
  yesQuantity: bigint
  noQuantity: bigint
  outcome: boolean | null
  locked: boolean
}

export interface UsdcMarketAccount {
  version: number
  bump: number
  marketId: bigint
  label: string
  authority: Address
  resolver: Address
  usdcMint: Address
  totalLpShares: bigint
  liquidityParamB: bigint
  baseBPerUsdc: bigint
  numWords: number
  words: WordState[]
  status: MarketStatus
  createdAt: bigint
  locksAt: bigint
  resolvedAt: bigint | null
  tradeFeeBps: number
  protocolFeeBps: number
  accumulatedFees: bigint
  trackedCollateral: bigint
  winnerLiability: bigint
  /** Rake on winning redemptions, bps of payout. 0 on pre-upgrade markets. */
  redeemRakeBps: number
  /** Lifetime rake taken by redeem (reporting only). */
  rakeCollected: bigint
}

function u64LE(n: bigint): Uint8Array {
  const buf = new ArrayBuffer(8)
  new DataView(buf).setBigUint64(0, n, true)
  return new Uint8Array(buf)
}

function concat(...arrays: Uint8Array[]): Uint8Array {
  const len = arrays.reduce((s, a) => s + a.length, 0)
  const out = new Uint8Array(len)
  let off = 0
  for (const a of arrays) {
    out.set(a, off)
    off += a.length
  }
  return out
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const addrEncoder = getAddressEncoder()

export async function getMarketPDA(
  marketId: bigint
): Promise<[Address, number]> {
  const [pda, bump] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: ['market', u64LE(marketId)],
  })
  return [pda, bump]
}

export async function getYesMintPDA(
  marketId: bigint,
  wordIndex: number
): Promise<[Address, number]> {
  const [pda, bump] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: ['yes_mint', u64LE(marketId), new Uint8Array([wordIndex])],
  })
  return [pda, bump]
}

export async function getNoMintPDA(
  marketId: bigint,
  wordIndex: number
): Promise<[Address, number]> {
  const [pda, bump] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: ['no_mint', u64LE(marketId), new Uint8Array([wordIndex])],
  })
  return [pda, bump]
}

/**
 * Derive ATA address for a given mint + owner.
 * Allows PDAs as owners (allowOwnerOffCurve = true in on-chain context).
 */
export async function getAssociatedTokenAddress(
  mint: Address,
  owner: Address
): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [
      addrEncoder.encode(owner),
      addrEncoder.encode(TOKEN_PROGRAM),
      addrEncoder.encode(mint),
    ],
  })
  return pda
}

/** Derive the market's USDC vault (ATA owned by market PDA) */
export async function getVaultAddress(marketId: bigint): Promise<Address> {
  const [marketPda] = await getMarketPDA(marketId)
  return getAssociatedTokenAddress(USDC_MINT, marketPda)
}

export async function createAtaIx(
  payer: Address,
  owner: Address,
  mint: Address
): Promise<Instruction> {
  const ata = await getAssociatedTokenAddress(mint, owner)
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: ata, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ] as AccountMeta[],
    // discriminator 1 = create_idempotent (no-op if ATA already exists)
    data: new Uint8Array([1]),
  }
}

export async function createBuyIx(
  trader: Address,
  marketId: bigint,
  wordIndex: number,
  direction: 'YES' | 'NO',
  quantity: bigint,
  maxCost: bigint
): Promise<Instruction> {
  const [marketPda] = await getMarketPDA(marketId)
  const vault = await getVaultAddress(marketId)
  const traderUsdc = await getAssociatedTokenAddress(USDC_MINT, trader)
  const [tokenMint] = direction === 'YES'
    ? await getYesMintPDA(marketId, wordIndex)
    : await getNoMintPDA(marketId, wordIndex)
  const traderTokenAccount = await getAssociatedTokenAddress(tokenMint, trader)

  return {
    programAddress: PROGRAM_ID,
    accounts: [
      { address: trader, role: AccountRole.WRITABLE_SIGNER },
      { address: marketPda, role: AccountRole.WRITABLE },
      { address: vault, role: AccountRole.WRITABLE },
      { address: traderUsdc, role: AccountRole.WRITABLE },
      { address: tokenMint, role: AccountRole.WRITABLE },
      { address: traderTokenAccount, role: AccountRole.WRITABLE },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ] as AccountMeta[],
    data: concat(
      DISC_BUY,
      new Uint8Array([wordIndex]),
      new Uint8Array([direction === 'YES' ? 0 : 1]),
      u64LE(quantity),
      u64LE(maxCost)
    ),
  }
}

// ── Account deserialization ──────────────────────────────

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

export function base58Encode(bytes: Uint8Array): string {
  const digits = [0]
  for (const byte of bytes) {
    let carry: number = byte
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8
      digits[j] = carry % 58
      carry = (carry / 58) | 0
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = (carry / 58) | 0
    }
  }
  let str = ''
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) str += '1'
  for (let i = digits.length - 1; i >= 0; i--)
    str += BASE58_ALPHABET[digits[i]!]
  return str
}

function readAddress(data: Uint8Array, offset: number): Address {
  return base58Encode(data.slice(offset, offset + 32)) as Address
}

function readU64(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true)
}

function readI64(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset + offset, 8).getBigInt64(0, true)
}

function readU16(data: Uint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset + offset, 2).getUint16(0, true)
}

function readU32(data: Uint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true)
}

function readBorshString(data: Uint8Array, offset: number): [string, number] {
  const len = readU32(data, offset)
  offset += 4
  const str = new TextDecoder().decode(data.slice(offset, offset + len))
  offset += len
  return [str, offset]
}

function readOptionBool(data: Uint8Array, offset: number): [boolean | null, number] {
  const flag = data[offset]
  offset += 1
  if (flag === 0) return [null, offset]
  const val = data[offset] !== 0
  offset += 1
  return [val, offset]
}

function readOptionI64(data: Uint8Array, offset: number): [bigint | null, number] {
  const flag = data[offset]
  offset += 1
  if (flag === 0) return [null, offset]
  const val = readI64(data, offset)
  offset += 8
  return [val, offset]
}

export function deserializeMarketAccount(data: Uint8Array): UsdcMarketAccount | null {
  if (data.length < 50) return null
  if (!arraysEqual(data.slice(0, 8), DISC_MARKET)) return null

  let off = 8
  const version = data[off]!; off += 1
  const bump = data[off]!; off += 1
  const marketId = readU64(data, off); off += 8

  let label: string
  ;[label, off] = readBorshString(data, off)

  const authority = readAddress(data, off); off += 32
  const resolver = readAddress(data, off); off += 32
  const usdcMint = readAddress(data, off); off += 32

  const totalLpShares = readU64(data, off); off += 8
  const liquidityParamB = readU64(data, off); off += 8
  const baseBPerUsdc = readU64(data, off); off += 8
  const numWords = data[off]!; off += 1

  const words: WordState[] = []
  for (let i = 0; i < 8; i++) {
    const wordIndex = data[off]!; off += 1
    let wordLabel: string
    ;[wordLabel, off] = readBorshString(data, off)
    const yesMint = readAddress(data, off); off += 32
    const noMint = readAddress(data, off); off += 32
    const yesQuantity = readI64(data, off); off += 8
    const noQuantity = readI64(data, off); off += 8
    let outcome: boolean | null
    ;[outcome, off] = readOptionBool(data, off)
    const locked = data[off] !== 0; off += 1
    off += 31 // _reserved

    words.push({ wordIndex, label: wordLabel, yesMint, noMint, yesQuantity, noQuantity, outcome, locked })
  }

  const status = data[off] as MarketStatus; off += 1
  const createdAt = readI64(data, off); off += 8
  const locksAt = readI64(data, off); off += 8
  let resolvedAt: bigint | null
  ;[resolvedAt, off] = readOptionI64(data, off)
  const tradeFeeBps = readU16(data, off); off += 2
  const protocolFeeBps = readU16(data, off); off += 2
  const accumulatedFees = readU64(data, off); off += 8
  const trackedCollateral = readU64(data, off); off += 8
  const winnerLiability = readU64(data, off); off += 8
  // Carved out of the first 10 bytes of the old `_reserved`, so a market created
  // before the rake upgrade reads 0 for both (those bytes were zeroed at init).
  const redeemRakeBps = readU16(data, off); off += 2
  const rakeCollected = readU64(data, off)

  return {
    version, bump, marketId, label, authority, resolver, usdcMint,
    totalLpShares, liquidityParamB, baseBPerUsdc,
    numWords, words: words.slice(0, numWords),
    status, createdAt, locksAt, resolvedAt,
    tradeFeeBps, protocolFeeBps, accumulatedFees,
    trackedCollateral, winnerLiability, redeemRakeBps, rakeCollected,
  }
}

export function decodeBase64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

/** Wire format: one signature-count byte, then the fee payer's signature. */
export function signatureOf(signedTx: Uint8Array): string {
  return base58Encode(signedTx.subarray(1, 65))
}
