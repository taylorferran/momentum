// The bot's signing keys, kept outside the repo (default ~/.config/gameday), in
// the Solana CLI's format (a JSON array of 64 bytes). The admin key is the
// programs' deployer, the Solana CLI default wallet. Node only.

import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createKeyPairFromBytes, getAddressFromPublicKey, type Address } from '@solana/kit'
import { keySigner, type Signer } from '../lib/chain/send'

export const KEY_DIR = process.env.GAMEDAY_KEYS ?? join(homedir(), '.config', 'gameday')
export const ADMIN_PATH = process.env.ADMIN_KEYPAIR ?? join(homedir(), '.config', 'solana', 'id.json')

export interface Key extends Signer { keys: CryptoKeyPair; path: string }

export async function loadKey(path: string): Promise<Key> {
  const bytes = Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[])
  const keys = await createKeyPairFromBytes(bytes)
  const address = await getAddressFromPublicKey(keys.publicKey)
  return { ...keySigner(address, keys), keys, path }
}

/** Load a role's key, making it on first use. */
export async function roleKey(role: 'oracle' | 'keeper' | 'house' | 'relayer'): Promise<Key> {
  const path = join(KEY_DIR, `${role}.json`)
  if (!existsSync(path)) {
    mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 })
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const d = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url')
    const x = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
    writeFileSync(path, JSON.stringify([...d, ...x]), { mode: 0o600 })
  }
  return loadKey(path)
}

export const adminKey = () => loadKey(ADMIN_PATH)

/** A fresh key pair for a new account (an order book), and its address. */
export async function freshKey(): Promise<{ keys: CryptoKeyPair; address: Address }> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url')
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const keys = await createKeyPairFromBytes(Uint8Array.from([...d, ...x]))
  return { keys, address: await getAddressFromPublicKey(keys.publicKey) }
}
