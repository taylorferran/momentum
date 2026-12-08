use anchor_lang::prelude::*;

use crate::math::{self, Health, Pos};

pub const MAX_POSITIONS: usize = 8;
pub const MAX_CONDITIONALS: usize = 8;
pub const MAX_SPLINES: usize = 8;
pub const MAX_REGIONS: usize = 10;

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_SETTLING: u8 = 1;
pub const STATUS_SETTLED: u8 = 2;

/// Book tag bit: the resting order is reduce-only (adds nothing to margin).
pub const TAG_REDUCE_ONLY: u32 = 1;

pub const TRIGGER_TAKE_PROFIT: u8 = 1;
pub const TRIGGER_STOP_LOSS: u8 = 2;
pub const TRIGGER_HOME_SCORES: u8 = 3;
pub const TRIGGER_AWAY_SCORES: u8 = 4;
pub const TRIGGER_NEXT_SCORE_BY: u8 = 5;
pub const TRIGGER_PERIOD_ENDS: u8 = 6;
pub const TRIGGER_SCORE_IS: u8 = 7;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Tier {
    /// Up to this many lots (0.01 contract each).
    pub max_lots: u64,
    pub max_leverage: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PerpsConfig {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub mint: Pubkey,
    pub treasury: Pubkey,
    pub vault: Pubkey,
    /// The house's backstop trader account.
    pub backstop: Pubkey,
    pub feed_program: Pubkey,
    pub tiers: [Tier; 3],
    pub paused: bool,
    pub bump: u8,
    pub vault_bump: u8,
}

impl PerpsConfig {
    pub fn tiers(&self) -> [math::Tier; 3] {
        self.tiers.map(|t| math::Tier { max_lots: t.max_lots, max_leverage: t.max_leverage })
    }

    /// Fill band half-width in ticks: 1 / max leverage of the first tier.
    pub fn band_ticks(&self) -> u32 {
        let lev = self.tiers[0].max_leverage.max(1) as u32;
        1_000_000 / lev / math::TICK_PPM
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug)]
pub struct MarketParams {
    pub taker_fee_ppm: u32,
    pub maker_fee_ppm: u32,
    pub liq_fee_ppm: u32,
    pub funding_interest_ppm: i32,
    pub funding_clamp_ppm: i32,
    pub funding_cap_hourly_ppm: i32,
}

impl Default for MarketParams {
    /// Phoenix's fees and funding constants; the liquidation fee and hourly cap are chosen here.
    fn default() -> Self {
        MarketParams {
            taker_fee_ppm: 350,
            maker_fee_ppm: 50,
            liq_fee_ppm: 10_000,
            funding_interest_ppm: 100,
            funding_clamp_ppm: 500,
            funding_cap_hourly_ppm: 5_000,
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct PerpMarket {
    pub feed: Pubkey,
    pub book: Pubkey,
    pub splines: Pubkey,
    pub status: u8,
    pub params: MarketParams,
    /// Funding paid by longs per contract, USDC * 1e12.
    pub cum_funding: i128,
    pub premium_sum: i64,
    pub premium_samples: u32,
    pub last_premium_ts: i64,
    pub last_funding_ts: i64,
    pub last_hourly_rate_ppm: i64,
    pub basis_ema: i64,
    pub ema_slot: u64,
    pub mark_ppm: u32,
    pub final_ppm: u32,
    pub open_positions: u32,
    pub fees_accrued: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Position {
    /// Default (all zeros) = empty slot.
    pub market: Pubkey,
    pub lots: i64,
    /// |entry notional| in micro-USDC; entry = quote / |lots|.
    pub quote: i64,
    pub funding_snapshot: i128,
    /// Resting non-reduce-only lots, for initial margin.
    pub bid_lots: u64,
    pub ask_lots: u64,
    /// The last mark this account saw for the market (used for margin when it isn't passed).
    pub last_mark_ppm: u32,
}

impl Position {
    pub fn pos(&self) -> Pos {
        Pos { lots: self.lots, quote: self.quote }
    }
    pub fn apply(&mut self, buy: bool, lots: u64, price_ppm: u32) -> i128 {
        let mut p = self.pos();
        let pnl = p.apply(buy, lots, price_ppm);
        self.lots = p.lots;
        self.quote = p.quote;
        pnl
    }
    pub fn is_empty(&self) -> bool {
        self.market == Pubkey::default()
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Conditional {
    pub id: u32,
    pub active: bool,
    pub market: Pubkey,
    pub trigger: u8,
    pub trigger_price_ppm: u32,
    /// NextScoreBy: 0 home, 1 away. PeriodEnds: the period. ScoreIs: home score.
    pub param_a: u16,
    /// ScoreIs: away score.
    pub param_b: u16,
    pub play_seq_at: u32,
    pub score_home_at: u16,
    pub score_away_at: u16,
    pub buy: bool,
    /// 0 = the whole position (closing orders).
    pub lots: u64,
    pub slippage_ppm: u32,
    pub reduce_only: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Trader {
    pub authority: Pubkey,
    pub position_authority: Pubkey,
    pub portfolio: u8,
    pub subaccount: u8,
    pub bump: u8,
    /// Deposits plus realised PnL, funding and fees. Can go negative; the backstop covers that.
    pub collateral: i64,
    /// An isolated account whose collateral covers the most its position can lose: never liquidated.
    pub covered: bool,
    pub has_spline: bool,
    pub positions: [Position; MAX_POSITIONS],
    pub conditionals: [Conditional; MAX_CONDITIONALS],
    pub next_conditional_id: u32,
}

impl Trader {
    pub fn isolated(&self) -> bool {
        self.subaccount > 0
    }

    pub fn find(&self, market: &Pubkey) -> Option<usize> {
        self.positions.iter().position(|p| &p.market == market)
    }

    /// The slot for `market`, creating it if needed. An isolated account holds one market.
    pub fn slot_for(&mut self, market: Pubkey, cum: i128) -> Result<usize> {
        if let Some(i) = self.find(&market) {
            return Ok(i);
        }
        if self.isolated() {
            require!(self.positions.iter().all(|p| p.is_empty()), crate::PerpsError::IsolatedOneMarket);
        }
        let i = self.positions.iter().position(|p| p.is_empty()).ok_or(crate::PerpsError::TooManyPositions)?;
        self.positions[i] = Position { market, funding_snapshot: cum, ..Default::default() };
        Ok(i)
    }

    pub fn settle_funding(&mut self, i: usize, cum: i128) -> i128 {
        let p = &mut self.positions[i];
        let owed = math::funding_owed(p.lots, cum, p.funding_snapshot);
        p.funding_snapshot = cum;
        self.collateral = (self.collateral as i128 - owed) as i64;
        owed
    }

    /// Effective collateral and initial margin. `cur` is valued at `mark` with its unsettled
    /// funding; other markets at the last mark this account saw for them.
    pub fn health(&self, tiers: &[math::Tier], cur: &Pubkey, mark: u32, cum: i128) -> Health {
        let mut h = Health { ec: self.collateral as i128, initial: 0 };
        for p in self.positions.iter().filter(|p| !p.is_empty()) {
            let m = if &p.market == cur { mark } else { p.last_mark_ppm };
            h.ec += p.pos().upnl(m);
            if &p.market == cur {
                h.ec -= math::funding_owed(p.lots, cum, p.funding_snapshot);
            }
            h.initial += math::initial_margin(tiers, p.lots, p.bid_lots, p.ask_lots, m);
        }
        h
    }

    /// Free slots with nothing left in them.
    pub fn cleanup(&mut self) {
        for p in self.positions.iter_mut() {
            if !p.is_empty() && p.lots == 0 && p.bid_lots == 0 && p.ask_lots == 0 {
                *p = Position::default();
            }
        }
    }

    /// Take profit and stop loss go when a position flips or closes.
    pub fn cancel_tpsl(&mut self, market: &Pubkey) {
        for c in self.conditionals.iter_mut() {
            if c.active && &c.market == market && matches!(c.trigger, TRIGGER_TAKE_PROFIT | TRIGGER_STOP_LOSS) {
                c.active = false;
            }
        }
    }

    pub fn cancel_conditionals(&mut self, market: &Pubkey) {
        for c in self.conditionals.iter_mut() {
            if &c.market == market {
                c.active = false;
            }
        }
    }

    pub fn open_positions(&self) -> usize {
        self.positions.iter().filter(|p| !p.is_empty() && p.lots != 0).count()
    }

    /// Isolated, one position, and collateral covers its worst case at full time plus fees and a
    /// 1% funding buffer.
    pub fn is_covered(&self, taker_fee_ppm: u32) -> bool {
        if !self.isolated() {
            return false;
        }
        let open: Vec<&Position> = self.positions.iter().filter(|p| !p.is_empty()).collect();
        let [p] = open.as_slice() else { return false };
        if p.lots == 0 || p.bid_lots > 0 || p.ask_lots > 0 {
            return false;
        }
        let worst = math::max_loss(&p.pos());
        let buffer = p.quote as i128 / 100 + math::fee(math::notional(p.lots.unsigned_abs(), 1_000_000), taker_fee_ppm);
        self.collateral as i128 >= worst + buffer
    }
}

/// One spline region: `density` lots at every tick offset in `start..end`.
#[zero_copy]
#[derive(Default, Debug)]
pub struct Region {
    pub start: u32,
    pub end: u32,
    pub density: u64,
    /// Lots taken since the last update, from the inside out.
    pub filled: u64,
    pub hidden_take: u64,
    /// 0 = no expiry.
    pub lifespan_slots: u64,
    pub created_slot: u64,
}

#[zero_copy]
#[derive(Debug)]
pub struct Spline {
    /// The market maker's trader account.
    pub owner: Pubkey,
    pub max_long_lots: u64,
    pub max_short_lots: u64,
    pub leverage_decrease_bps: u32,
    pub mid_ticks: u32,
    pub n_bid: u8,
    pub n_ask: u8,
    pub active: u8,
    /// What arming an event trigger costs, micro-USDC per contract per minute, for a home and an
    /// away score: two little-endian u16s (`set_trigger_rates`). 0: this owner doesn't arm them.
    pub trigger_rates: [u8; 4],
    pub _pad: [u8; 1],
    pub bids: [Region; MAX_REGIONS],
    pub asks: [Region; MAX_REGIONS],
}

#[account(zero_copy)]
pub struct Splines {
    pub market: Pubkey,
    pub splines: [Spline; MAX_SPLINES],
}
