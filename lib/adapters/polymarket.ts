// SERVER-ONLY. Polymarket's public price history (no key). Prices themselves come
// from Jupiter; this only fills in the line before we started watching.

import { z } from 'zod'
import { getJson, RateGate } from '../server/http'
import type { Point } from '../model/series'

const gate = new RateGate(250)
const schema = z.looseObject({ history: z.array(z.looseObject({ t: z.number(), p: z.number() })) })

/** Minute-level from `fromS` to now (unix seconds). */
export async function fetchHistory(token: string, fromS: number, toS = Math.floor(Date.now() / 1000)): Promise<Point[]> {
  // The finest steps are only kept for short ranges.
  const fidelity = toS - fromS > 12 * 3600 ? 10 : 1
  const r = await gate.run(() => getJson(
    `https://clob.polymarket.com/prices-history?market=${token}&startTs=${fromS}&endTs=${toS}&fidelity=${fidelity}`, schema))
  return r.history.filter((h) => h.p >= 0 && h.p <= 1).map((h): Point => [h.t, h.p]).sort((a, b) => a[0] - b[0])
}

const fast = new RateGate(50)
const midSchema = z.looseObject({ mid: z.union([z.string(), z.number()]).nullish() })

/** The live midpoint of one outcome token from Polymarket's order book (no key), or null. */
export async function fetchMid(token: string): Promise<number | null> {
  const r = await fast.run(() => getJson(`https://clob.polymarket.com/midpoint?token_id=${encodeURIComponent(token)}`, midSchema, { timeoutMs: 4_000 }))
  const p = Number(r.mid)
  return Number.isFinite(p) && p > 0 && p < 1 ? p : null
}
