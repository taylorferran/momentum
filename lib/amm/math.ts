// The LMSR fixed-point math of Mentioned's Yes/No program, mirrored byte for
// byte so a quote here is exactly what the program charges or pays.
//
// Pure: no RPC, no wallet. Safe on both sides of the client/server line.

export interface PoolWord {
  yesQuantity: bigint
  noQuantity: bigint
}

export const MAX_REDEEM_RAKE_BPS = 1000

/** Winning payout in USDC base units for `tokens`, mirroring redeem()'s floored rake. */
export function redeemPayoutBaseUnits(tokens: bigint, redeemRakeBps: number | undefined): bigint {
  const bps = BigInt(Math.max(0, Math.min(MAX_REDEEM_RAKE_BPS, Math.trunc(redeemRakeBps ?? 0))))
  if (bps === 0n) return tokens
  return tokens - (tokens * bps) / 10_000n
}

const FP = 1_000_000n         // PRECISION = 1e6
const LN2_FP = 693_147n       // ln(2) * 1e6, truncated (same constant as Rust)

// fp_exp / fp_ln evaluate their series at 1e9 and truncate to 1e6 once at the
// end (EXTRA / INTERNAL_SCALE in the program). V2 only.
const EXTRA = 1_000n
const INTERNAL = FP * EXTRA   // 1e9

/**
 * Fixed-point exp, upgraded program. Input: i64 scaled by 1e6, output scaled by
 * 1e6. Mirrors fp_exp() in the program: x = k*ln2 + r with k ROUNDED (so |r| <=
 * ln(2)/2), Taylor series to r⁶ evaluated at 1e9, shifted by 2^k, truncated to
 * 1e6 once at the end.
 */
function fpExpV2(x: bigint): bigint {
  if (x < -20_000_000n) return 0n
  if (x > 30_000_000n) throw new Error('MathOverflow in fpExp')

  // k = round(x / ln2), via floor((x + ln2/2) / ln2). LN2_FP / 2n truncates to
  // 346_573, exactly as the Rust `LN2 / 2` does.
  const y = x + LN2_FP / 2n
  let k: bigint
  if (y >= 0n) {
    k = y / LN2_FP
  } else {
    k = (y - LN2_FP + 1n) / LN2_FP
  }
  const r = (x - k * LN2_FP) * EXTRA

  const r2 = r * r / INTERNAL
  const r3 = r2 * r / INTERNAL
  const r4 = r3 * r / INTERNAL
  const r5 = r4 * r / INTERNAL
  const r6 = r5 * r / INTERNAL
  const expR = INTERNAL + r + r2 / 2n + r3 / 6n + r4 / 24n + r5 / 120n + r6 / 720n

  const result = k >= 0n ? expR << k : expR >> (-k)
  return result / EXTRA
}

/**
 * Fixed-point ln, upgraded program. Mirrors fp_ln() in the program:
 * ln(m) = 2*atanh(z), z = (m-1)/(m+1), terms through z¹³, evaluated at 1e9.
 */
function fpLnV2(x: bigint): bigint {
  if (x <= 0n) throw new Error('fpLn: input must be > 0')

  let m = x
  let k = 0n
  while (m >= 2n * FP) { m >>= 1n; k += 1n }
  while (m < FP)        { m <<= 1n; k -= 1n }

  const z = (m - FP) * INTERNAL / (m + FP)
  const z2 = z * z / INTERNAL

  let term = z
  let acc = z
  for (const d of [3n, 5n, 7n, 9n, 11n, 13n]) {
    term = term * z2 / INTERNAL
    acc += term / d
  }
  const lnM = 2n * acc / EXTRA

  return k * LN2_FP + lnM
}

// Clamp on the normalised exponent, mirroring EXP_FLOOR in the program. fpExp
// already returns 0 below -20; this only keeps the value in range.
const EXP_FLOOR = -21_000_000n

/**
 * Log-sum-exp normalisation, mirroring normalised_exps() in the program. With
 * m = max(qYes, qNo) both exponents are <= 0, so fp_exp can never hit its
 * overflow guard — which is what used to freeze a word (every buy AND sell
 * reverting) once either side passed 30*b.
 */
function normalisedExps(qYes: bigint, qNo: bigint, b: bigint): [bigint, bigint, bigint] {
  const m = qYes > qNo ? qYes : qNo
  let dYes = (qYes - m) * FP / b
  let dNo = (qNo - m) * FP / b
  if (dYes < EXP_FLOOR) dYes = EXP_FLOOR
  if (dNo < EXP_FLOOR) dNo = EXP_FLOOR
  return [m, fpExpV2(dYes), fpExpV2(dNo)]
}

/** binary_lmsr_cost on the upgraded program: m + b * ln(e^((qYes-m)/b) + e^((qNo-m)/b)). */
function lmsrCostV2(qYes: bigint, qNo: bigint, b: bigint): bigint {
  const [m, expYes, expNo] = normalisedExps(qYes, qNo, b)
  const lnSum = fpLnV2(expYes + expNo)
  const cost = m + b * lnSum / FP
  return cost < 0n ? 0n : cost
}

function lmsrCost(qYes: bigint, qNo: bigint, b: bigint): bigint {
  return b === 0n ? 0n : lmsrCostV2(qYes, qNo, b)
}

/** Implied YES price for a word (0–1 float). Uses float for display only. */
export function impliedYesPrice(word: PoolWord, b: bigint): number {
  if (b === 0n) return 0.5
  // Use float for smooth UI display — small display error is acceptable
  const diff = (Number(word.noQuantity) - Number(word.yesQuantity)) / Number(b)
  return 1 / (1 + Math.exp(diff))
}

/** Estimated buy cost in USDC base units — exact on-chain fixed-point math. */
export function estimateBuyCost(
  word: PoolWord,
  b: bigint,
  direction: 'YES' | 'NO',
  sharesBaseUnits: bigint
): bigint {
  if (sharesBaseUnits <= 0n || b === 0n) return 0n
  const qYes = word.yesQuantity
  const qNo  = word.noQuantity
  const before = lmsrCost(qYes, qNo, b)
  const after  = direction === 'YES'
    ? lmsrCost(qYes + sharesBaseUnits, qNo, b)
    : lmsrCost(qYes, qNo + sharesBaseUnits, b)
  return after > before ? after - before : 0n
}

/** Estimated sell return in USDC base units — exact on-chain fixed-point math. */
export function estimateSellReturn(
  word: PoolWord,
  b: bigint,
  direction: 'YES' | 'NO',
  sharesBaseUnits: bigint
): bigint {
  if (sharesBaseUnits <= 0n || b === 0n) return 0n
  const qYes = word.yesQuantity
  const qNo  = word.noQuantity
  const before = lmsrCost(qYes, qNo, b)
  const after  = direction === 'YES'
    ? lmsrCost(qYes - sharesBaseUnits, qNo, b)
    : lmsrCost(qYes, qNo - sharesBaseUnits, b)
  return before > after ? before - after : 0n
}

/** Binary search: max shares purchasable for a given USDC budget (all in base units). */
export function sharesForUsdc(
  word: PoolWord,
  b: bigint,
  direction: 'YES' | 'NO',
  usdcBaseUnits: bigint
): bigint {
  if (usdcBaseUnits <= 0n || b === 0n) return 0n

  // Upper bound: at most budget / price, doubled for safety
  // Use float for the initial upper bound estimate only
  const price = direction === 'YES'
    ? 1 / (1 + Math.exp((Number(word.noQuantity) - Number(word.yesQuantity)) / Number(b)))
    : 1 - 1 / (1 + Math.exp((Number(word.noQuantity) - Number(word.yesQuantity)) / Number(b)))
  const hiFloat = Number(usdcBaseUnits) / Math.max(0.001, price * 0.4)
  let lo = 0n
  let hi = BigInt(Math.ceil(hiFloat) + 1)

  // 80 iterations gives sub-1 base-unit precision
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2n
    if (mid === lo) break
    let cost: bigint
    try {
      cost = estimateBuyCost(word, b, direction, mid)
    } catch {
      // mid is too large and causes fpExp overflow — treat as cost > budget
      hi = mid
      continue
    }
    if (cost <= usdcBaseUnits) {
      lo = mid
    } else {
      hi = mid
    }
  }
  return lo
}

/**
 * Shares a stake buys when the stake is everything the wallet pays: LMSR cost
 * PLUS the trade fee (charged on top of cost). Sizing by `sharesForUsdc(stake)`
 * alone spends stake + fee, so "Max" on a full balance asked for more USDC than
 * the wallet held and failed as insufficient funds.
 *
 * The cost budget is stake / (1 + fee), less one base unit in case the program
 * rounds its fee up, so cost + floor(cost * feeBps / 10_000) <= stake.
 */
export function sharesForStake(
  word: PoolWord,
  b: bigint,
  direction: 'YES' | 'NO',
  stakeBaseUnits: bigint,
  feeBps: number,
): bigint {
  if (stakeBaseUnits <= 0n) return 0n
  const bps = BigInt(Math.max(0, Math.floor(feeBps || 0)))
  const budget = bps > 0n ? (stakeBaseUnits * 10_000n) / (10_000n + bps) - 1n : stakeBaseUnits
  return sharesForUsdc(word, b, direction, budget)
}
