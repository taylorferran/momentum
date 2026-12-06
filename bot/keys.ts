// The bot's signing keys, kept outside the repo (default ~/.config/gameday), in
// the Solana CLI's format (a JSON array of 64 bytes). The admin key is the
// programs' deployer, the Solana CLI default wallet. Node only.
//
// On a host (Railway), each key comes from a variable holding that same JSON array:
// GAMEDAY_KEY_ORACLE, GAMEDAY_KEY_KEEPER, GAMEDAY_KEY_HOUSE, GAMEDAY_KEY_RELAYER and
// ADMIN_KEY. A variable wins over the file. A key that is in neither is an error:
// only `pnpm chain:setup` makes new ones, since a made-up oracle or keeper key isn't
// the one the programs trust and every transaction it signs would fail.

import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createKeyPairFromBytes, getAddressFromPublicKey, type Address } from '@solana/kit'
import { keySigner, type Signer } from '../lib/chain/send'

export const KEY_DIR = process.env.GAMEDAY_KEYS ?? join(homedir(), '.config', 'gameday')
export const ADMIN_PATH = process.env.ADMIN_KEYPAIR ?? join(homedir(), '.config', 'solana', 'id.json')

export interface Key extends Signer { keys: CryptoKeyPair; path: string; /** The 64 secret bytes, for Kora. */ bytes: Uint8Array }

async function fromBytes(bytes: Uint8Array, path: string): Promise<Key> {
  if (bytes.length !== 64) throw new Error(`${path}: a key is a JSON array of 64 numbers`)
  const keys = await createKeyPairFromBytes(bytes)
  const address = await getAddressFromPublicKey(keys.publicKey)
  return { ...keySigner(address, keys), keys, path, bytes }
}

const parse = (json: string, where: string) => {
  try { return Uint8Array.from(JSON.parse(json) as number[]) } catch { throw new Error(`${where}: not a JSON array of 64 numbers`) }
}

export async function loadKey(path: string, envName?: string): Promise<Key> {
  const v = envName ? process.env[envName]?.trim() : undefined
  if (v) return fromBytes(parse(v, envName!), `env:${envName}`)
  if (!existsSync(path)) throw new Error(`No key: set ${envName ?? 'it'} or put the key at ${path}`)
  return fromBytes(parse(readFileSync(path, 'utf8'), path), path)
}

/** Load a role's key: from GAMEDAY_KEY_<ROLE> or its file. `create` (chain:setup only) makes one when there is none. */
export async function roleKey(role: 'oracle' | 'keeper' | 'house' | 'relayer', create = false): Promise<Key> {
  const path = join(KEY_DIR, `${role}.json`)
  const envName = `GAMEDAY_KEY_${role.toUpperCase()}`
  if (!process.env[envName]?.trim() && !existsSync(path)) {
    if (!create) throw new Error(`No ${role} key: set ${envName} (the JSON array from ${role}.json) or run pnpm chain:setup`)
    mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 })
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const d = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url')
    const x = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
    writeFileSync(path, JSON.stringify([...d, ...x]), { mode: 0o600 })
  }
  return loadKey(path, envName)
}

export const adminKey = () => loadKey(ADMIN_PATH, 'ADMIN_KEY')

/** A fresh key pair for a new account (an order book), and its address. */
export async function freshKey(): Promise<{ keys: CryptoKeyPair; address: Address }> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url')
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const keys = await createKeyPairFromBytes(Uint8Array.from([...d, ...x]))
  return { keys, address: await getAddressFromPublicKey(keys.publicKey) }
}
