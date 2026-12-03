// SERVER-ONLY. Mentioned's own public API (paid Yes/No markets). Reads only;
// trades go through app/api/mentioned/*.

import { z } from 'zod'
import { env } from '../server/env'
import { getJson, RateGate, UpstreamError } from '../server/http'
import { decodeBase64, deserializeMarketAccount, type UsdcMarketAccount } from '../amm/sdk'

const gate = new RateGate(100)
const get = <T>(path: string, schema: z.ZodType<T>, headers?: Record<string, string>) =>
  gate.run(() => getJson(`${env.mentionedUrl}${path}`, schema, { headers }))

const listSchema = z.looseObject({
  markets: z.array(z.looseObject({
    marketId: z.string(),
    title: z.string(),
    category: z.string().nullish(),
    slug: z.string().nullish(),
    status: z.number(),
    locksAt: z.string(),
    eventStartTime: z.string().nullish(),
    words: z.array(z.looseObject({ label: z.string(), yesPrice: z.number(), noPrice: z.number(), outcome: z.boolean().nullable() })),
    feeBps: z.number(), rakeBps: z.number(),
  })),
})
export type MentionedSummary = z.infer<typeof listSchema>['markets'][number]

export const fetchMarkets = async (): Promise<MentionedSummary[]> => (await get('/api/paid-markets/list', listSchema)).markets

const snapshot = z.looseObject({ account: z.string().nullable() })

/** Raw on-chain account bytes, decoded with the program's own layout. */
export async function fetchMarketAccount(marketId: string): Promise<UsdcMarketAccount | null> {
  const s = await get(`/api/paid-markets/market/${marketId}`, snapshot)
  return s.account ? deserializeMarketAccount(decodeBase64(s.account)) : null
}

const positions = z.looseObject({
  positions: z.array(z.looseObject({
    marketId: z.string(), marketTitle: z.string(), marketStatus: z.number(),
    wordIndex: z.number(), wordLabel: z.string(),
    yesShares: z.string(), noShares: z.string(),
    yesPrice: z.number(), noPrice: z.number(), outcome: z.boolean().nullable(),
    estValueUsdc: z.string(), costBasisUsdc: z.string(),
  })),
})
export type MentionedPosition = z.infer<typeof positions>['positions'][number]

/** `session` is the viewer's own Mentioned session, when they have one: owner reads are fresher. */
export const fetchPositions = async (wallet: string, session: string | null): Promise<MentionedPosition[]> =>
  (await get(`/api/paid-markets/user-positions?wallet=${wallet}`, positions, session ? { authorization: `Bearer ${session}` } : undefined)).positions

// ── Most-said and free markets ───────────────────────────

const majoritySchema = z.looseObject({
  markets: z.array(z.looseObject({
    marketId: z.string(), title: z.string(), category: z.string().nullish(), slug: z.string().nullish(),
    status: z.number(), lockTs: z.string().nullish(), eventStartTime: z.string().nullish(),
    poolUsdc: z.string(), unitPrice: z.string(),
    words: z.array(z.looseObject({ word: z.string().nullable(), wordHash: z.string(), oddsPct: z.number(), outcome: z.number(), units: z.number() })),
  })),
})
export type MajoritySummary = z.infer<typeof majoritySchema>['markets'][number]
export const fetchMajority = async (): Promise<MajoritySummary[]> => (await get('/api/paid-majority/list', majoritySchema)).markets

const numeric = z.union([z.number(), z.string()]).transform(Number).pipe(z.number().finite())
const freeSchema = z.looseObject({
  markets: z.array(z.looseObject({
    id: z.number(), title: z.string(), category: z.string().nullish(), slug: z.string().nullish(),
    status: z.string(), market_type: z.string(),
    lock_time: z.string().nullish(), event_start_time: z.string().nullish(),
    words_prices: z.array(z.looseObject({
      word_id: z.number(), word: z.string(), yes_price: numeric, no_price: numeric, resolved_outcome: z.boolean().nullable(),
    })).nullish(),
  })),
})
export type FreeSummary = z.infer<typeof freeSchema>['markets'][number]
export const fetchFree = async (): Promise<FreeSummary[]> => (await get('/api/custom', freeSchema)).markets

const majorityPositions = z.looseObject({
  positions: z.array(z.looseObject({ wordHash: z.string(), word: z.string().nullable(), units: z.string(), outcome: z.number() })),
})
export type MajorityPosition = z.infer<typeof majorityPositions>['positions'][number]
export const fetchMajorityPositions = async (marketId: string, wallet: string): Promise<MajorityPosition[]> =>
  (await get(`/api/paid-majority/my-positions?id=${marketId}&wallet=${wallet}`, majorityPositions)).positions

const freePositions = z.looseObject({
  positions: z.array(z.looseObject({
    market_id: z.number(), word_id: z.number(), word: z.string(), market_title: z.string(), market_status: z.string(),
    market_slug: z.string().nullish(), market_type: z.string(),
    yes_shares: numeric, no_shares: numeric, tokens_spent: numeric, tokens_received: numeric,
  })),
})
export type FreePosition = z.infer<typeof freePositions>['positions'][number]
export const fetchFreePositions = async (wallet: string): Promise<FreePosition[]> =>
  (await get(`/api/custom/user-activity?wallet=${wallet}`, freePositions)).positions

export const majorityUrl = (m: { slug?: string | null; marketId: string }) =>
  m.slug ? `${env.mentionedUrl}/paidmajoritymarket/${encodeURIComponent(m.slug)}` : `${env.mentionedUrl}/paidmajority/${m.marketId}`
export const freeUrl = (slug: string | null | undefined) => (slug ? `${env.mentionedUrl}/free/${encodeURIComponent(slug)}` : `${env.mentionedUrl}/markets`)

const proofs = z.looseObject({
  proofs: z.array(z.looseObject({ word: z.string(), quote: z.string().nullable(), vodSeconds: z.number().nullable() })),
})
export type MentionedProof = z.infer<typeof proofs>['proofs'][number]

/** The sentence a word was said in. Published only once its outcome is set. */
export const fetchProofs = async (marketId: string): Promise<MentionedProof[]> =>
  (await get(`/api/resolution-proof?type=amm&id=${marketId}`, proofs)).proofs

export const mentionedUrl = (s: { slug?: string | null; marketId: string }) =>
  s.slug ? `${env.mentionedUrl}/paid/${encodeURIComponent(s.slug)}` : `${env.mentionedUrl}/market/${s.marketId}`

// ── Trades, prices and chat ──────────────────────────────

const chartSchema = z.looseObject({
  words: z.array(z.looseObject({ wordIndex: z.number(), history: z.array(z.looseObject({ t: z.number(), p: z.number() })) })),
})
/** Price of YES after each trade, per word. */
export const fetchChart = async (marketId: string) => (await get(`/api/paid-markets/chart?id=${marketId}`, chartSchema)).words

const paidTrades = z.looseObject({
  trades: z.array(z.looseObject({
    signature: z.string(), wordIndex: z.number(), direction: z.string(), isBuy: z.boolean(),
    cost: z.number(), impliedPrice: z.number(), trader: z.string(), username: z.string().nullish(), blockTime: z.string(),
  })),
})
export type PaidTrade = z.infer<typeof paidTrades>['trades'][number]
export const fetchTrades = async (marketId: string): Promise<PaidTrade[]> => (await get(`/api/paid-markets/trades?id=${marketId}`, paidTrades)).trades

const picks = z.looseObject({
  bets: z.array(z.looseObject({
    signature: z.string(), word: z.string().nullable(), owner: z.string(), username: z.string().nullish(), cost: numeric, blockTime: z.string(),
  })),
})
export type Pick = z.infer<typeof picks>['bets'][number]
export const fetchPicks = async (marketId: string): Promise<Pick[]> => (await get(`/api/paid-majority/recent-bets?id=${marketId}`, picks)).bets

const freeTrades = z.looseObject({
  trades: z.array(z.looseObject({
    id: z.number(), wallet: z.string(), username: z.string().nullish(), word: z.string(), action: z.string(), side: z.string(),
    cost: numeric, created_at: z.string(),
  })),
})
export type FreeTrade = z.infer<typeof freeTrades>['trades'][number]
export const fetchFreeTrades = async (id: number): Promise<FreeTrade[]> => (await get(`/api/custom/${id}/trades?limit=20`, freeTrades)).trades

const chatSchema = z.array(z.looseObject({
  id: z.number(), username: z.string().nullish(), wallet: z.string(), message: z.string(), created_at: z.string(),
}))
export type Chat = z.infer<typeof chatSchema>[number]
/** `paid_<id>`, `paidmaj_<id>` or `custom_<id>`. */
export const fetchChat = (eventId: string): Promise<Chat[]> => get(`/api/chat/event?eventId=${eventId}`, chatSchema)

const history = z.looseObject({
  words: z.record(z.string(), z.looseObject({ said: z.number(), total: z.number(), recent: z.array(z.boolean()) })),
})
export type WordHistory = z.infer<typeof history>['words']
/** How each word fared in past markets. Null when this Mentioned doesn't have the endpoint yet. */
export async function fetchWordHistory(words: string[]): Promise<WordHistory | null> {
  const q = words.slice(0, 40).map((w) => `word=${encodeURIComponent(w)}`).join('&')
  try {
    return (await get(`/api/word-history?${q}`, history)).words
  } catch (e) {
    if (e instanceof UpstreamError && (e.status === 404 || e.status === 405)) return null
    throw e
  }
}

// ── Live feed (lock stream) ──────────────────────────────

export const feedSnapshot = z.looseObject({
  type: z.literal('snapshot'),
  status: z.enum(['idle', 'starting', 'live', 'ended']),
  words: z.array(z.looseObject({
    wordIndex: z.number(), word: z.string(), threshold: z.number(), count: z.number(), confident: z.number(),
    /** The mention that reached the threshold, once one has. */
    hit: z.looseObject({ offsetMs: z.number(), snippet: z.string(), at: z.string() }).nullable(),
  })),
  lines: z.array(z.looseObject({ id: z.number(), text: z.string(), startMs: z.number() })),
})
const feedLine = z.looseObject({ type: z.literal('line'), id: z.number(), text: z.string(), startMs: z.number() })
export const feedMessage = z.union([feedSnapshot, feedLine])
export type FeedMessage = z.infer<typeof feedMessage>

/**
 * Follow one market's live feed until `signal` aborts. Reconnects with backoff.
 * `onState` reports whether the stream is up, so a dead feed is visible.
 */
export async function followFeed(
  marketId: string,
  signal: AbortSignal,
  onMessage: (m: FeedMessage) => void,
  onState: (state: 'ok' | 'error', detail?: string) => void,
): Promise<void> {
  let backoff = 1_000
  while (!signal.aborted) {
    try {
      const res = await fetch(`${env.mentionedUrl}/api/live-feed?marketId=${marketId}`, {
        headers: { authorization: `Bearer ${env.mentionedKey}`, accept: 'text/event-stream' },
        signal, cache: 'no-store',
      })
      if (!res.ok || !res.body) throw new Error(`live feed answered ${res.status}`)
      onState('ok')
      backoff = 1_000
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += value
        let cut: number
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, cut)
          buf = buf.slice(cut + 2)
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
          if (!data) continue
          let json: unknown
          try { json = JSON.parse(data) } catch { continue }
          const msg = feedMessage.safeParse(json)
          if (msg.success) onMessage(msg.data)
        }
        // A well-formed feed never builds up a block this large.
        if (buf.length > 1_000_000) throw new Error('live feed sent an oversized message')
      }
    } catch (e) {
      if (signal.aborted) return
      onState('error', (e as Error).message)
    }
    await new Promise((r) => setTimeout(r, backoff))
    backoff = Math.min(backoff * 2, 30_000)
  }
}
