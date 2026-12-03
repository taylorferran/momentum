// Borsh coding driven by the Anchor IDLs in contracts/idl: instruction data and
// account decoding for gusdc, feed, swing and perps. The zero-copy (bytemuck)
// types in these programs are laid out with no padding, so the same sequential
// reader decodes them. Client-safe: used by the browser, the setup script and the bot.

import { getAddressDecoder, getAddressEncoder, type Address } from '@solana/kit'

export type IdlType =
  | string
  | { array: [IdlType, number] }
  | { vec: IdlType }
  | { option: IdlType }
  | { defined: { name: string } }

interface IdlField { name: string; type: IdlType }
interface IdlTypeDef {
  name: string
  type: { kind: 'struct'; fields: IdlField[] } | { kind: 'enum'; variants: { name: string; fields?: IdlField[] }[] }
}
export interface IdlAccountMeta {
  name: string
  writable?: boolean
  signer?: boolean
  address?: string
  pda?: { seeds: ({ kind: 'const'; value: number[] } | { kind: 'account'; path: string } | { kind: 'arg'; path: string })[] }
}
export interface IdlInstruction { name: string; discriminator: number[]; accounts: IdlAccountMeta[]; args: IdlField[] }
export interface Idl {
  address: string
  instructions: IdlInstruction[]
  accounts?: { name: string; discriminator: number[] }[]
  types?: IdlTypeDef[]
  errors?: { code: number; name: string; msg?: string }[]
}

const addrEnc = getAddressEncoder()
const addrDec = getAddressDecoder()

class Writer {
  private parts: number[] = []
  u(n: bigint | number, bytes: number, signed = false) {
    let v = BigInt(n)
    if (signed && v < 0n) v += 1n << BigInt(bytes * 8)
    for (let i = 0; i < bytes; i++) { this.parts.push(Number(v & 0xffn)); v >>= 8n }
  }
  raw(b: ArrayLike<number>) { for (let i = 0; i < b.length; i++) this.parts.push(b[i]!) }
  out() { return Uint8Array.from(this.parts) }
}

class Reader {
  o = 0
  constructor(readonly b: Uint8Array) {}
  u(bytes: number, signed = false): bigint {
    if (this.o + bytes > this.b.length) throw new Error('Account data ended early')
    let v = 0n
    for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(this.b[this.o + i]!)
    this.o += bytes
    if (signed && v >= 1n << BigInt(bytes * 8 - 1)) v -= 1n << BigInt(bytes * 8)
    return v
  }
  raw(n: number) { const s = this.b.subarray(this.o, this.o + n); this.o += n; return s }
}

const INTS: Record<string, [number, boolean]> = {
  u8: [1, false], i8: [1, true], u16: [2, false], i16: [2, true], u32: [4, false], i32: [4, true],
  u64: [8, false], i64: [8, true], u128: [16, false], i128: [16, true],
}

export class Coder {
  private types = new Map<string, IdlTypeDef>()
  constructor(readonly idl: Idl) {
    for (const t of idl.types ?? []) this.types.set(t.name, t)
  }

  private def(name: string): IdlTypeDef {
    const t = this.types.get(name)
    if (!t) throw new Error(`Unknown type ${name}`)
    return t
  }

  private enc(w: Writer, t: IdlType, v: unknown): void {
    if (typeof t === 'string') {
      const int = INTS[t]
      if (int) return w.u(v as number | bigint, int[0], int[1])
      if (t === 'bool') return w.u(v ? 1 : 0, 1)
      if (t === 'pubkey') return w.raw(addrEnc.encode(v as Address))
      if (t === 'string') { const b = new TextEncoder().encode(v as string); w.u(b.length, 4); return w.raw(b) }
      if (t === 'bytes') { const b = v as Uint8Array; w.u(b.length, 4); return w.raw(b) }
      throw new Error(`Can't encode ${t}`)
    }
    if ('array' in t) {
      const [inner, n] = t.array
      const list = v as ArrayLike<unknown>
      if (list.length !== n) throw new Error(`Expected ${n} items`)
      for (let i = 0; i < n; i++) this.enc(w, inner, list[i])
      return
    }
    if ('vec' in t) { const list = v as unknown[]; w.u(list.length, 4); for (const x of list) this.enc(w, t.vec, x); return }
    if ('option' in t) { if (v === null || v === undefined) return w.u(0, 1); w.u(1, 1); return this.enc(w, t.option, v) }
    const d = this.def(t.defined.name)
    if (d.type.kind === 'struct') {
      const o = v as Record<string, unknown>
      for (const f of d.type.fields) this.enc(w, f.type, o[f.name])
      return
    }
    // Enums: a variant name, or { Variant: { field: value } }.
    const name = typeof v === 'string' ? v : Object.keys(v as object)[0]!
    const i = d.type.variants.findIndex((x) => x.name === name)
    if (i < 0) throw new Error(`Unknown variant ${name} of ${d.name}`)
    w.u(i, 1)
    const fields = d.type.variants[i]!.fields ?? []
    const vals = typeof v === 'string' ? {} : (v as Record<string, Record<string, unknown>>)[name]!
    for (const f of fields) this.enc(w, f.type, vals[f.name])
  }

  private dec(r: Reader, t: IdlType): unknown {
    if (typeof t === 'string') {
      const int = INTS[t]
      if (int) { const v = r.u(int[0], int[1]); return int[0] <= 4 ? Number(v) : v }
      if (t === 'bool') return r.u(1) !== 0n
      if (t === 'pubkey') return addrDec.decode(r.raw(32))
      if (t === 'string') { const n = Number(r.u(4)); return new TextDecoder().decode(r.raw(n)) }
      throw new Error(`Can't decode ${t}`)
    }
    if ('array' in t) {
      const [inner, n] = t.array
      if (inner === 'u8') return Uint8Array.from(r.raw(n))
      return Array.from({ length: n }, () => this.dec(r, inner))
    }
    if ('vec' in t) { const n = Number(r.u(4)); return Array.from({ length: n }, () => this.dec(r, t.vec)) }
    if ('option' in t) return r.u(1) ? this.dec(r, t.option) : null
    const d = this.def(t.defined.name)
    if (d.type.kind === 'struct') {
      const o: Record<string, unknown> = {}
      for (const f of d.type.fields) o[f.name] = this.dec(r, f.type)
      return o
    }
    const i = Number(r.u(1))
    const variant = d.type.variants[i]
    if (!variant) throw new Error(`Bad variant ${i} of ${d.name}`)
    if (!variant.fields?.length) return variant.name
    const o: Record<string, unknown> = {}
    for (const f of variant.fields) o[f.name] = this.dec(r, f.type)
    return { [variant.name]: o }
  }

  instruction(name: string): IdlInstruction {
    const ix = this.idl.instructions.find((x) => x.name === name)
    if (!ix) throw new Error(`Unknown instruction ${name}`)
    return ix
  }

  /** Discriminator then each argument in order. */
  encodeIx(name: string, args: Record<string, unknown>): Uint8Array {
    const ix = this.instruction(name)
    const w = new Writer()
    w.raw(ix.discriminator)
    for (const a of ix.args) {
      if (!(a.name in args)) throw new Error(`${name}: missing argument ${a.name}`)
      this.enc(w, a.type, args[a.name])
    }
    return w.out()
  }

  encodeType(t: IdlType, v: unknown): Uint8Array { const w = new Writer(); this.enc(w, t, v); return w.out() }

  /** An account's fields, after checking its 8-byte discriminator. Null when the bytes are some other account. */
  decodeAccount<T>(name: string, data: Uint8Array): T | null {
    const a = this.idl.accounts?.find((x) => x.name === name)
    if (!a || data.length < 8 || a.discriminator.some((b, i) => data[i] !== b)) return null
    const r = new Reader(data)
    r.o = 8
    return this.dec(r, { defined: { name } }) as T
  }

  error(code: number): string | null {
    const e = this.idl.errors?.find((x) => x.code === code)
    return e ? e.msg ?? e.name : null
  }
}

/** Little-endian helpers for raw layouts (the order book). */
export const le = {
  u32: (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16)) + b[o + 3]! * 0x1000000,
  u64: (b: Uint8Array, o: number) => BigInt(le.u32(b, o)) + (BigInt(le.u32(b, o + 4)) << 32n),
}
