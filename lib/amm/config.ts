// Which Mentioned deployment the paid markets live on. Must match the cluster of
// MENTIONED_API_URL (www.mentioned.market is mainnet).

export type Cluster = 'mainnet' | 'devnet'

export const CLUSTER: Cluster = process.env.NEXT_PUBLIC_MENTIONED_CLUSTER === 'devnet' ? 'devnet' : 'mainnet'

export const CLUSTERS = {
  mainnet: {
    programId: '7pL3oze39xX7NmGFtndTz3EjhkCP9AcoVtX6fVmxm9pn',
    usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  },
  devnet: {
    programId: '9kSuebrHKKnFsgFcv5fc8S2gBazHA9Gki2NEWt2ft9tk',
    usdcMint: '6duUhxsjpsRasCSmvejAad4hH7aSyuBba99iZvsCsDum',
  },
} as const

export const PAID_PROGRAM_ID = CLUSTERS[CLUSTER].programId
export const PAID_USDC_MINT = CLUSTERS[CLUSTER].usdcMint

// Mentioned's stake limits on a paid Yes/No word:
// net spend per word and side, and the smallest buy.
export const MAX_POSITION_USDC = 15_000_000n
export const MIN_BUY_USDC = 500_000n
export const USDC = 1_000_000
