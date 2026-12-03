// SERVER-ONLY. All configuration, read once.

import type { DataMode, LeagueId } from '../model/types'
import { LEAGUES } from '../matching/teams'

const str = (k: string) => process.env[k]?.trim() || null
const url = (k: string, fallback: string) => (str(k) ?? fallback).replace(/\/+$/, '')

function mode(): DataMode {
  const m = str('DATA_MODE')
  return m === 'replay' || m === 'mock' ? m : 'live'
}

function leagues(): LeagueId[] {
  const want = (str('LIVE_LEAGUES') ?? 'nfl,epl').split(',').map((s) => s.trim().toLowerCase())
  const ok = LEAGUES.filter((l) => want.includes(l))
  return ok.length ? ok : ['nfl']
}

/** Solana's own public endpoint. Enough for one person; set SOLANA_RPC_URL for more. */
const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com'

export const env = {
  mode: mode(),
  leagues: leagues(),
  mentionedUrl: url('MENTIONED_API_URL', 'https://www.mentioned.market'),
  /** Key for Mentioned's live feed. Unset: no live transcript, locks come from chain state. */
  mentionedKey: str('MENTIONED_API_KEY'),
  jupUrl: url('JUP_API_URL', 'https://api.jup.ag/prediction/v1'),
  jupKey: str('JUP_API_KEY'),
  kalshiUrl: url('KALSHI_API_URL', 'https://api.elections.kalshi.com/trade-api/v2'),
  /** On by default: Kalshi's public prices, compared with the Solana venues. Not tradable here. */
  showKalshi: str('SHOW_KALSHI') !== 'false',
  /** Off for now: Mentioned isn't polled and its markets, words and positions are left out everywhere. */
  showMentioned: str('SHOW_MENTIONED') === 'true',
  /** Unlicensed public feeds, fine for a demo. Set to false to run without them. */
  showEspn: str('SHOW_ESPN') !== 'false',
  showNews: str('SHOW_NEWS') !== 'false',
  rpcUrl: str('SOLANA_RPC_URL') ?? PUBLIC_RPC,
  rpcIsPublic: !str('SOLANA_RPC_URL'),
  demoWallet: str('DEMO_WALLET'),
  replayFixture: str('REPLAY_FIXTURE') ?? 'replay-nba-min-okc.json',
  /** The public origin, when behind a proxy that rewrites Host. */
  publicOrigin: str('PUBLIC_ORIGIN'),
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
export const isWallet = (s: unknown): s is string => typeof s === 'string' && BASE58.test(s)
