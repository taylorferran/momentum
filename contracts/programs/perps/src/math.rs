//! Pure Perps arithmetic (docs/contracts.md §6): units, PnL, entry price, funding, margin, mark.
//!
//! Units: prices are ppm (1_000_000 = $1 a contract); the book ticks at 0.1 cent (1_000 ppm).
//! Sizes are lots of 0.01 contract. Money is micro-USDC. Rounding goes against the trader.

pub const PPM: i128 = 1_000_000;
pub const TICK_PPM: u32 = 1_000;
pub const MIN_TICK: u32 = 1;
pub const MAX_TICK: u32 = 999;
/// micro-USDC of notional per lot per ppm of price: lots * ppm / 100.
pub const LOT_DIV: i128 = 100;
/// The funding accumulator is in USDC * 1e12 per contract; a position owes lots * Δ / 1e8 micro-USDC.
pub const FUNDING_DIV: i128 = 100_000_000;
pub const EMA_SLOTS: i128 = 375;

/// Notional of `lots` at `price_ppm`, micro-USDC (rounded down).
pub fn notional(lots: u64, price_ppm: u32) -> i128 {
    lots as i128 * price_ppm as i128 / LOT_DIV
}

pub fn ceil_div(a: i128, b: i128) -> i128 {
    if a >= 0 {
        (a + b - 1) / b
    } else {
        a / b
    }
}

/// Fee in micro-USDC on a notional, rounded up.
pub fn fee(notional: i128, fee_ppm: u32) -> i128 {
    ceil_div(notional * fee_ppm as i128, PPM)
}

/// A position: signed lots and the absolute entry notional (`entry = quote / |lots|`, Phoenix's way).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Pos {
    pub lots: i64,
    pub quote: i64,
}

impl Pos {
    pub fn signed_quote(&self) -> i128 {
        if self.lots >= 0 {
            self.quote as i128
        } else {
            -(self.quote as i128)
        }
    }

    /// Unrealised PnL at `mark_ppm`.
    pub fn upnl(&self, mark_ppm: u32) -> i128 {
        let value = if self.lots >= 0 {
            notional(self.lots as u64, mark_ppm)
        } else {
            -notional(self.lots.unsigned_abs(), mark_ppm)
        };
        value - self.signed_quote()
    }

    pub fn entry_ppm(&self) -> u32 {
        if self.lots == 0 {
            0
        } else {
            (self.quote as i128 * LOT_DIV / self.lots.unsigned_abs() as i128) as u32
        }
    }

    /// Apply a fill; returns realised PnL. Entry is recalculated when the position grows, kept
    /// when it shrinks, and reset when it closes or flips.
    pub fn apply(&mut self, buy: bool, lots: u64, price_ppm: u32) -> i128 {
        if lots == 0 {
            return 0;
        }
        let d: i64 = if buy { lots as i64 } else { -(lots as i64) };
        let val = notional(lots, price_ppm);
        if self.lots == 0 || (self.lots > 0) == (d > 0) {
            self.lots += d;
            self.quote += val as i64;
            return 0;
        }
        let held = self.lots.unsigned_abs();
        let close = lots.min(held);
        let closed_quote = self.quote as i128 * close as i128 / held as i128;
        let close_val = notional(close, price_ppm);
        let pnl = if self.lots > 0 { close_val - closed_quote } else { closed_quote - close_val };
        self.quote -= closed_quote as i64;
        self.lots += if d > 0 { close as i64 } else { -(close as i64) };
        let rest = lots - close;
        if self.lots == 0 {
            self.quote = 0;
        }
        if rest > 0 {
            self.lots = if d > 0 { rest as i64 } else { -(rest as i64) };
            self.quote = notional(rest, price_ppm) as i64;
        }
        pnl
    }
}

/// What a position owes in funding since its snapshot (positive = pays). Payments round up,
/// receipts round down.
pub fn funding_owed(lots: i64, cum_now: i128, snapshot: i128) -> i128 {
    let owed = lots as i128 * (cum_now - snapshot);
    if owed >= 0 {
        ceil_div(owed, FUNDING_DIV)
    } else {
        -((-owed) / FUNDING_DIV)
    }
}

/// Phoenix's funding: F (per 8 h, ppm) = P + clamp(I - P, -R, R). Returns the hourly rate in ppm,
/// capped at `cap_hourly_ppm`.
pub fn hourly_funding_ppm(avg_premium_ppm: i64, interest_ppm: i64, clamp_ppm: i64, cap_hourly_ppm: i64) -> i64 {
    let f = avg_premium_ppm + (interest_ppm - avg_premium_ppm).clamp(-clamp_ppm, clamp_ppm);
    (f / 8).clamp(-cap_hourly_ppm, cap_hourly_ppm)
}

/// The accumulator's step for one hour at `index_ppm`.
pub fn funding_step(index_ppm: u32, hourly_ppm: i64) -> i128 {
    index_ppm as i128 * hourly_ppm as i128
}

/// Premium in ppm: (mark - index) / index.
pub fn premium_ppm(mark_ppm: u32, index_ppm: u32) -> i64 {
    if index_ppm == 0 {
        return 0;
    }
    ((mark_ppm as i128 - index_ppm as i128) * PPM / index_ppm as i128) as i64
}

pub fn median(v: &mut [i128]) -> Option<i128> {
    if v.is_empty() {
        return None;
    }
    v.sort_unstable();
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2 })
}

/// EMA over 375 slots of `x`.
pub fn ema(prev: i128, x: i128, slots: u64) -> i128 {
    let w = (slots as i128).min(EMA_SLOTS);
    prev + (x - prev) * w / EMA_SLOTS
}

/// Mark = median(index, median(best bid, best ask, last trade), index + basis EMA), kept in 1c..99c.
pub fn mark_ppm(index: u32, best_bid: Option<u32>, best_ask: Option<u32>, last: Option<u32>, basis_ema: i128) -> u32 {
    let mut parts: Vec<i128> = [best_bid, best_ask, last].into_iter().flatten().map(|p| p as i128).collect();
    let book = median(&mut parts).unwrap_or(index as i128);
    let mut three = [index as i128, book, index as i128 + basis_ema];
    let m = median(&mut three).unwrap_or(index as i128);
    m.clamp(10_000, 990_000) as u32
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tier {
    pub max_lots: u64,
    pub max_leverage: u8,
}

pub fn max_leverage(tiers: &[Tier], abs_lots: u64) -> u8 {
    tiers.iter().find(|t| abs_lots <= t.max_lots).or(tiers.last()).map(|t| t.max_leverage.max(1)).unwrap_or(1)
}

/// Margin for a position of `lots` at `mark_ppm`.
pub fn position_margin(tiers: &[Tier], lots: i64, mark_ppm: u32) -> i128 {
    let abs = lots.unsigned_abs();
    ceil_div(notional(abs, mark_ppm), max_leverage(tiers, abs) as i128)
}

/// Initial margin for one market: the position plus the worse of "all bids fill" and "all asks fill".
pub fn initial_margin(tiers: &[Tier], lots: i64, bid_lots: u64, ask_lots: u64, mark_ppm: u32) -> i128 {
    let base = position_margin(tiers, lots, mark_ppm);
    let bids = position_margin(tiers, lots + bid_lots as i64, mark_ppm) - base;
    let asks = position_margin(tiers, lots - ask_lots as i64, mark_ppm) - base;
    base + bids.max(asks).max(0)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Health {
    pub ec: i128,
    pub initial: i128,
}

impl Health {
    pub fn cancel(&self) -> i128 {
        self.initial * 73 / 100
    }
    pub fn maintenance(&self) -> i128 {
        self.initial / 2
    }
    pub fn backstop(&self) -> i128 {
        self.initial / 5
    }
    pub fn high_risk(&self) -> i128 {
        self.initial / 10
    }
    /// 0 Safe, 1 At risk, 2 Cancellable, 3 Liquidatable, 4 Backstop, 5 High risk.
    pub fn tier(&self) -> u8 {
        if self.ec >= self.initial {
            0
        } else if self.ec < self.high_risk() {
            5
        } else if self.ec < self.backstop() {
            4
        } else if self.ec < self.maintenance() {
            3
        } else if self.ec <= self.cancel() {
            2
        } else {
            1
        }
    }
}

/// The most a position can lose by full time: longs their entry, shorts $1 minus entry.
pub fn max_loss(p: &Pos) -> i128 {
    if p.lots >= 0 {
        p.quote as i128
    } else {
        notional(p.lots.unsigned_abs(), 1_000_000) - p.quote as i128
    }
}

/// IOC price limit `slippage_ppm` away from `mark`, in ticks.
pub fn slippage_limit_ticks(buy: bool, mark_ppm: u32, slippage_ppm: u32) -> u32 {
    let m = mark_ppm as i128;
    let t = if buy {
        (m * (PPM + slippage_ppm as i128) / PPM) / TICK_PPM as i128
    } else {
        ceil_div(m * (PPM - slippage_ppm as i128).max(0) / PPM, TICK_PPM as i128)
    };
    (t as u32).clamp(MIN_TICK, MAX_TICK)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIERS: [Tier; 3] = [
        Tier { max_lots: 1_000_000, max_leverage: 5 },
        Tier { max_lots: 5_000_000, max_leverage: 3 },
        Tier { max_lots: u64::MAX, max_leverage: 2 },
    ];

    #[test]
    fn entry_through_increase_reduce_flip() {
        let mut p = Pos::default();
        // Buy 100 contracts (10_000 lots) at 60c, then 100 more at 70c: entry 65c.
        assert_eq!(p.apply(true, 10_000, 600_000), 0);
        assert_eq!(p.apply(true, 10_000, 700_000), 0);
        assert_eq!(p.entry_ppm(), 650_000);
        // Sell half at 80c: +15c on 100 contracts = $15, entry kept.
        assert_eq!(p.apply(false, 10_000, 800_000), 15_000_000);
        assert_eq!(p.entry_ppm(), 650_000);
        // Sell 150 at 50c: closes 100 for -$15, then short 50 at 50c.
        assert_eq!(p.apply(false, 15_000, 500_000), -15_000_000);
        assert_eq!((p.lots, p.entry_ppm()), (-5_000, 500_000));
        assert_eq!(p.upnl(400_000), 5_000_000);
    }

    #[test]
    fn funding_round_trip() {
        // Premium of +1% for an hour: F = 1% + clamp(0.01% - 1%, ±0.05%) = 0.95% per 8h.
        let h = hourly_funding_ppm(10_000, 100, 500, 5_000);
        assert_eq!(h, 1_187); // 9_500 / 8, rounded down
        let step = funding_step(500_000, h);
        // A 100-contract long at 50c pays 100 * 0.5 * 0.1187% = $0.05935.
        assert_eq!(funding_owed(10_000, step, 0), 59_350);
        assert_eq!(funding_owed(-10_000, step, 0), -59_350);
        assert_eq!(hourly_funding_ppm(1_000_000, 100, 500, 5_000), 5_000);
    }

    #[test]
    fn mark_is_median_of_three() {
        assert_eq!(mark_ppm(500_000, Some(480_000), Some(520_000), Some(600_000), 0), 500_000);
        // One venue spike on the book can't move the mark alone.
        assert_eq!(mark_ppm(500_000, Some(900_000), Some(910_000), Some(905_000), 0), 500_000);
        assert_eq!(mark_ppm(500_000, Some(540_000), Some(560_000), None, 40_000), 540_000);
        assert_eq!(mark_ppm(500_000, None, None, None, 0), 500_000);
    }

    #[test]
    fn margin_and_tiers() {
        // 1,000 contracts at 50c: $500 notional at 5x = $100.
        assert_eq!(position_margin(&TIERS, 100_000, 500_000), 100_000_000);
        // Resting bids of 500 more raise initial margin by their extra.
        assert_eq!(initial_margin(&TIERS, 100_000, 50_000, 0, 500_000), 150_000_000);
        // Asks that would flip it to a 500 short need less than the bids, so bids count.
        assert_eq!(initial_margin(&TIERS, 100_000, 50_000, 150_000, 500_000), 150_000_000);
        let h = |ec| Health { ec, initial: 1_095 }.tier();
        assert_eq!((h(1_095), h(900), h(790), h(500), h(200), h(100)), (0, 1, 2, 3, 4, 5));
        assert_eq!(max_leverage(&TIERS, 2_000_000), 3);
        assert_eq!(max_leverage(&TIERS, 9_000_000), 2);
    }

    #[test]
    fn max_loss_and_slippage() {
        let mut short = Pos::default();
        short.apply(false, 14_000, 700_000);
        assert_eq!(max_loss(&short), 42_000_000);
        assert_eq!(slippage_limit_ticks(true, 500_000, 2_500), 501);
        assert_eq!(slippage_limit_ticks(false, 500_000, 100_000), 450);
    }
}
