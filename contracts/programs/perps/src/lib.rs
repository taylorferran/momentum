//! Perps: an order-book perpetuals exchange the way Phoenix runs one, on a game's win chance
//! (docs/contracts.md §6). Settles at 0 or $1 at full time; no liquidation while the Feed is
//! halted; conditional orders that fire on game events; covered isolated accounts for Lock profit.
//!
//! Makers (and spline owners) touched by an order are passed as writable `Trader` accounts in the
//! remaining accounts. Matching stops at the first resting order whose owner isn't there.
//!
//! Hackathon simplification: margin values the market being traded at its live mark and any other
//! market the account holds at the last mark it saw there (`Position::last_mark_ppm`).
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use book::{Book, BookError, ExtFill, MatchEnv, NewOrder, Order, OrderKind as BookKind, SelfTrade as BookSelfTrade, Side};
use feed::Feed;

pub mod math;
pub mod state;

use math::{fee, notional, TICK_PPM};
pub use state::*;

declare_id!("CCPm6x1yEfSi3GWrwXVJr81K68BdXoE7yh2b3hpVBgwg");

/// Recommended book size: 256 orders a side (about 33 KB, created by the admin's client).
pub const BOOK_CAPACITY: usize = 256;
pub const BOOK_LEN: usize = book::account_len(BOOK_CAPACITY);
pub const PREMIUM_EVERY_S: i64 = 60;
pub const FUNDING_EVERY_S: i64 = 3_600;
/// A liquidation step takes at most 10% of the depth within 5 cents of the mark.
pub const LIQ_DEPTH_TICKS: u32 = 50;
pub const TP_SLIPPAGE_PPM: u32 = 2_500;
/// The Swing program: its markets may draw on a trading account (`swing_pay`) for a Swing order.
pub const SWING_PROGRAM: Pubkey = anchor_lang::solana_program::pubkey!("H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT");
pub const SL_SLIPPAGE_PPM: u32 = 100_000;
/// The app's fee payer (Kora, behind `/api/relay`). An order that can take liquidity needs its
/// signature while the game is live, so it passes through the relay, which holds it for a moment
/// (a speed bump, the way Betfair delays in-play bets): nobody trades the house's quotes faster
/// than the house can requote them.
#[cfg(not(feature = "test-relayer"))]
pub const RELAYER: Pubkey = anchor_lang::solana_program::pubkey!("4BaPFEgJ6iL6cu5UvAYa9Cg89ySZXGF7QAT29vCGbu9G");
#[cfg(feature = "test-relayer")]
pub const RELAYER: Pubkey = anchor_lang::solana_program::pubkey!("GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB");
/// How long an armed event trigger lasts: its premium buys exactly this.
pub const ARM_S: i64 = 900;
/// A Feed not published for this long is stale: nothing new opens against it.
pub const STALE_FEED_S: i64 = 60;

#[program]
pub mod perps {
    use super::*;

    // ----- Admin ------------------------------------------------------------------------------

    pub fn init_config(ctx: Context<InitConfig>, keeper: Pubkey, backstop: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.keeper = keeper;
        c.mint = ctx.accounts.mint.key();
        c.treasury = ctx.accounts.treasury.key();
        c.vault = ctx.accounts.vault.key();
        c.backstop = backstop;
        c.feed_program = feed::ID;
        c.tiers = [
            Tier { max_lots: 1_000_000, max_leverage: 5 },
            Tier { max_lots: 5_000_000, max_leverage: 3 },
            Tier { max_lots: u64::MAX, max_leverage: 2 },
        ];
        c.bump = ctx.bumps.config;
        c.vault_bump = ctx.bumps.vault;
        Ok(())
    }

    pub fn set_config(ctx: Context<AdminConfig>, keeper: Pubkey, backstop: Pubkey, tiers: [Tier; 3], paused: bool) -> Result<()> {
        require!(tiers.iter().all(|t| t.max_leverage >= 1), PerpsError::BadParams);
        let c = &mut ctx.accounts.config;
        c.keeper = keeper;
        c.backstop = backstop;
        c.tiers = tiers;
        c.paused = paused;
        Ok(())
    }

    /// One market per Feed. The book account must already exist, owned by this program, zeroed
    /// and rent exempt.
    pub fn add_market(ctx: Context<AddMarket>, params: Option<MarketParams>) -> Result<()> {
        let key = ctx.accounts.market.key();
        {
            let b = &ctx.accounts.book;
            require_keys_eq!(*b.owner, crate::ID, PerpsError::BadBook);
            require!(Rent::get()?.is_exempt(b.lamports(), b.data_len()), PerpsError::BadBook);
            let mut data = b.try_borrow_mut_data()?;
            Book::init(&mut data, key.to_bytes()).map_err(book_err)?;
        }
        ctx.accounts.splines.load_init()?.market = key;
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        m.feed = ctx.accounts.feed.key();
        m.book = ctx.accounts.book.key();
        m.splines = ctx.accounts.splines.key();
        m.status = STATUS_OPEN;
        m.params = params.unwrap_or_default();
        m.last_premium_ts = now;
        m.last_funding_ts = now;
        m.mark_ppm = ctx.accounts.feed.price_ppm;
        m.bump = ctx.bumps.market;
        emit!(MarketAdded { market: key, feed: m.feed });
        Ok(())
    }

    pub fn set_params(ctx: Context<AdminMarket>, params: MarketParams) -> Result<()> {
        ctx.accounts.market.params = params;
        Ok(())
    }

    /// Fees accrued in a market go to the treasury.
    pub fn withdraw_fees(ctx: Context<WithdrawFees>) -> Result<()> {
        let amount = ctx.accounts.market.fees_accrued;
        ctx.accounts.market.fees_accrued = 0;
        vault_out(&ctx.accounts.config, &ctx.accounts.vault, &ctx.accounts.treasury, &ctx.accounts.token_program, amount)
    }

    // ----- Trader accounts --------------------------------------------------------------------

    pub fn create_trader(ctx: Context<CreateTrader>, portfolio: u8, subaccount: u8) -> Result<()> {
        let t = &mut ctx.accounts.trader;
        t.authority = ctx.accounts.authority.key();
        t.position_authority = t.authority;
        t.portfolio = portfolio;
        t.subaccount = subaccount;
        t.bump = ctx.bumps.trader;
        Ok(())
    }

    /// The cross account's owner or its trading key: open an isolated account (Lock profit) traded
    /// by the same key. `payer` funds the rent (a fee payer such as Kora, so the trader needs no SOL).
    pub fn create_isolated(ctx: Context<CreateIsolated>, subaccount: u8) -> Result<()> {
        require!(subaccount > 0, PerpsError::BadParams);
        let cross = &ctx.accounts.cross;
        let (authority, position_authority, portfolio) = (cross.authority, cross.position_authority, cross.portfolio);
        let t = &mut ctx.accounts.isolated;
        t.authority = authority;
        t.position_authority = position_authority;
        t.portfolio = portfolio;
        t.subaccount = subaccount;
        t.bump = ctx.bumps.isolated;
        Ok(())
    }

    pub fn delegate(ctx: Context<Owner>, position_authority: Pubkey) -> Result<()> {
        ctx.accounts.trader.position_authority = position_authority;
        Ok(())
    }

    pub fn deposit(ctx: Context<Funds>, amount: u64) -> Result<()> {
        let a = &ctx.accounts;
        token::transfer(
            CpiContext::new(
                a.token_program.to_account_info(),
                Transfer { from: a.user_usdc.to_account_info(), to: a.vault.to_account_info(), authority: a.authority.to_account_info() },
            ),
            amount,
        )?;
        let t = &mut ctx.accounts.trader;
        t.collateral = t.collateral.checked_add(amount as i64).ok_or(PerpsError::Overflow)?;
        emit!(CollateralMoved { trader: t.key(), amount: amount as i64, kind: 0 });
        Ok(())
    }

    /// Must leave the account Safe (tier 0).
    pub fn withdraw(ctx: Context<Funds>, amount: u64) -> Result<()> {
        let tiers = ctx.accounts.config.tiers();
        let t = &mut ctx.accounts.trader;
        t.collateral = t.collateral.checked_sub(amount as i64).ok_or(PerpsError::Overflow)?;
        require!(t.collateral >= 0, PerpsError::InsufficientCollateral);
        require!(t.health(&tiers, &Pubkey::default(), 0, 0).tier() == 0, PerpsError::InsufficientMargin);
        let key = t.key();
        let a = &ctx.accounts;
        vault_out(&a.config, &a.vault, &a.user_usdc, &a.token_program, amount)?;
        emit!(CollateralMoved { trader: key, amount: -(amount as i64), kind: 1 });
        Ok(())
    }

    /// Anyone: add collateral to any trading account. Swing pays sale proceeds and winnings this way.
    pub fn deposit_to(ctx: Context<DepositTo>, amount: u64) -> Result<()> {
        let a = &ctx.accounts;
        token::transfer(
            CpiContext::new(
                a.token_program.to_account_info(),
                Transfer { from: a.source.to_account_info(), to: a.vault.to_account_info(), authority: a.depositor.to_account_info() },
            ),
            amount,
        )?;
        let t = &mut ctx.accounts.trader;
        t.collateral = t.collateral.checked_add(amount as i64).ok_or(PerpsError::Overflow)?;
        emit!(CollateralMoved { trader: t.key(), amount: amount as i64, kind: 4 });
        Ok(())
    }

    /// Swing, by CPI only: pay for a Swing order from a cross account. The Swing market signs (only
    /// the Swing program can make it sign) and the money goes to a token account it owns; the
    /// account's owner or trading key signs too. Must leave the account Safe (tier 0).
    pub fn swing_pay(ctx: Context<SwingPay>, amount: u64) -> Result<()> {
        let tiers = ctx.accounts.config.tiers();
        let t = &mut ctx.accounts.trader;
        t.collateral = t.collateral.checked_sub(amount as i64).ok_or(PerpsError::Overflow)?;
        require!(t.collateral >= 0, PerpsError::InsufficientCollateral);
        require!(t.health(&tiers, &Pubkey::default(), 0, 0).tier() == 0, PerpsError::InsufficientMargin);
        let key = t.key();
        let a = &ctx.accounts;
        vault_out(&a.config, &a.vault, &a.dest, &a.token_program, amount)?;
        emit!(CollateralMoved { trader: key, amount: -(amount as i64), kind: 5 });
        Ok(())
    }

    /// Move collateral from the cross account (subaccount 0) to an isolated one.
    pub fn fund_isolated(ctx: Context<FundIsolated>, amount: u64) -> Result<()> {
        let tiers = ctx.accounts.config.tiers();
        let cross = &mut ctx.accounts.cross;
        cross.collateral = cross.collateral.checked_sub(amount as i64).ok_or(PerpsError::Overflow)?;
        require!(cross.collateral >= 0, PerpsError::InsufficientCollateral);
        require!(cross.health(&tiers, &Pubkey::default(), 0, 0).tier() == 0, PerpsError::InsufficientMargin);
        let iso = &mut ctx.accounts.isolated;
        iso.collateral = iso.collateral.checked_add(amount as i64).ok_or(PerpsError::Overflow)?;
        emit!(CollateralMoved { trader: iso.key(), amount: amount as i64, kind: 2 });
        Ok(())
    }

    /// Anyone: once an isolated account holds nothing, its collateral goes back to the cross account.
    pub fn sweep_isolated(ctx: Context<SweepIsolated>) -> Result<()> {
        let iso = &mut ctx.accounts.isolated;
        require!(iso.positions.iter().all(|p| p.is_empty()), PerpsError::StillOpen);
        let amount = iso.collateral.max(0);
        iso.collateral -= amount;
        iso.covered = false;
        ctx.accounts.cross.collateral += amount;
        emit!(CollateralMoved { trader: iso.key(), amount: -amount, kind: 3 });
        Ok(())
    }

    /// Anyone: set or clear an isolated account's `covered` flag.
    pub fn mark_covered(ctx: Context<MarkCovered>) -> Result<()> {
        let fee_ppm = ctx.accounts.market.params.taker_fee_ppm;
        let t = &mut ctx.accounts.trader;
        t.covered = t.is_covered(fee_ppm);
        emit!(CoveredSet { trader: t.key(), covered: t.covered });
        Ok(())
    }

    // ----- Trading ----------------------------------------------------------------------------

    pub fn place_order<'info>(ctx: Context<'_, '_, 'info, 'info, Trade<'info>>, args: PlaceOrderArgs) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, PerpsError::Paused);
        require!(!a.trader.has_spline, PerpsError::SplineAccount);
        require!(a.market.status == STATUS_OPEN && !a.feed.is_final(), PerpsError::MarketClosed);
        require!(!a.feed.is_halted() || args.reduce_only, PerpsError::Halted);
        // Orders that can take: through the relay while live, and never against a stale Feed.
        if !matches!(args.kind, OrderType::PostOnly) {
            if a.feed.is_live() {
                require!(relayed(ctx.remaining_accounts), PerpsError::NotRelayed);
            }
            if !args.reduce_only {
                require!(Clock::get()?.unix_timestamp - a.feed.publish_ts <= STALE_FEED_S, PerpsError::StaleFeed);
            }
        }
        let trader_key = a.trader.key();
        let mut makers = load_makers(ctx.remaining_accounts, &[trader_key])?;
        let mut splines = a.splines.load_mut()?;
        let o = OrderIn {
            buy: args.side == OrderSide::Buy,
            kind: args.kind.into(),
            price_ticks: args.price_ticks,
            lots: args.lots,
            reduce_only: args.reduce_only,
            min_fill: args.min_fill_lots,
            last_valid_slot: args.last_valid_slot,
            match_limit: args.match_limit,
            self_trade: args.self_trade.into(),
            check_margin: true,
        };
        let market_key = a.market.key();
        execute(
            Exec {
                cfg: &a.config,
                market: &mut a.market,
                market_key,
                feed: &a.feed,
                book: &a.book,
                splines: &mut splines,
                trader: &mut a.trader,
                trader_key,
                makers: &mut makers,
                slot: Clock::get()?.slot,
            },
            o,
        )?;
        save(&makers)
    }

    pub fn cancel_orders(ctx: Context<Trade>, order_ids: Vec<u64>) -> Result<()> {
        let a = &mut *ctx.accounts;
        let owner = a.trader.key().to_bytes();
        let removed: Vec<(Side, Order)> = {
            let mut data = a.book.try_borrow_mut_data()?;
            let mut bk = Book::load(&mut data).map_err(book_err)?;
            order_ids.iter().filter_map(|id| bk.cancel(&owner, *id)).map(|r| (r.side, r.order)).collect()
        };
        release(&mut a.trader, &a.market.key(), &removed);
        Ok(())
    }

    pub fn cancel_all(ctx: Context<Trade>) -> Result<()> {
        let a = &mut *ctx.accounts;
        let owner = a.trader.key().to_bytes();
        let removed = cancel_owned(&a.book, &owner, |_| true)?;
        release(&mut a.trader, &a.market.key(), &removed);
        Ok(())
    }

    // ----- Conditional orders -----------------------------------------------------------------

    /// An event trigger ("if they score, go long") is an option the house writes: it fills at the
    /// price before the play, so it costs a premium up front, at the rate the house's spline sets,
    /// for `ARM_S` of cover. It can't be armed while the Feed is halted (the play may already be
    /// known), and a closing one covers the position as it is now, not whatever it grows to.
    pub fn place_conditional<'info>(ctx: Context<'_, '_, 'info, 'info, Trade<'info>>, args: ConditionalArgs) -> Result<()> {
        let a = &mut *ctx.accounts;
        let f = &a.feed;
        require!(!f.is_final(), PerpsError::MarketClosed);
        let market = a.market.key();
        let t = &mut a.trader;
        let slot = t.conditionals.iter().position(|c| !c.active).ok_or(PerpsError::TooManyConditionals)?;
        let id = t.next_conditional_id;
        t.next_conditional_id += 1;
        let mut c = Conditional {
            id,
            active: true,
            market,
            play_seq_at: f.play_seq,
            score_home_at: f.score_home,
            score_away_at: f.score_away,
            buy: args.side == OrderSide::Buy,
            lots: args.lots,
            slippage_ppm: args.slippage_ppm,
            reduce_only: args.reduce_only,
            ..Default::default()
        };
        match args.trigger {
            Trigger::TakeProfit { price_ppm } | Trigger::StopLoss { price_ppm } => {
                c.trigger = if matches!(args.trigger, Trigger::TakeProfit { .. }) { TRIGGER_TAKE_PROFIT } else { TRIGGER_STOP_LOSS };
                c.trigger_price_ppm = price_ppm;
                c.reduce_only = true;
                c.lots = 0;
                if c.slippage_ppm == 0 {
                    c.slippage_ppm = if c.trigger == TRIGGER_TAKE_PROFIT { TP_SLIPPAGE_PPM } else { SL_SLIPPAGE_PPM };
                }
            }
            Trigger::HomeScores => c.trigger = TRIGGER_HOME_SCORES,
            Trigger::AwayScores => c.trigger = TRIGGER_AWAY_SCORES,
            Trigger::NextScoreBy { away } => {
                c.trigger = TRIGGER_NEXT_SCORE_BY;
                c.param_a = away as u16;
            }
            Trigger::PeriodEnds { period } => {
                c.trigger = TRIGGER_PERIOD_ENDS;
                c.param_a = period as u16;
            }
            Trigger::ScoreIs { home, away } => {
                c.trigger = TRIGGER_SCORE_IS;
                c.param_a = home;
                c.param_b = away;
            }
        }
        require!(c.reduce_only || c.lots > 0, PerpsError::BadParams);
        if c.slippage_ppm == 0 {
            c.slippage_ppm = SL_SLIPPAGE_PPM;
        }
        if !matches!(c.trigger, TRIGGER_TAKE_PROFIT | TRIGGER_STOP_LOSS) {
            require!(!f.is_halted(), PerpsError::HaltedArm);
            if c.reduce_only {
                let held = t.find(&market).map(|i| t.positions[i].lots).unwrap_or(0);
                require!(held != 0, PerpsError::NoPosition);
                c.buy = held < 0;
                if c.lots == 0 || c.lots > held.unsigned_abs() {
                    c.lots = held.unsigned_abs();
                }
            }
            let (owner, rate) = {
                let s = a.splines.load()?;
                let pick = |sp: &Spline| {
                    let r = sp.trigger_rates;
                    let home = u16::from_le_bytes([r[0], r[1]]) as u64;
                    let away = u16::from_le_bytes([r[2], r[3]]) as u64;
                    match c.trigger {
                        TRIGGER_HOME_SCORES => home,
                        TRIGGER_AWAY_SCORES => away,
                        TRIGGER_NEXT_SCORE_BY => if c.param_a == 1 { away } else { home },
                        _ => home.max(away),
                    }
                };
                s.splines.iter().filter(|sp| sp.active == 1).map(|sp| (sp.owner, pick(sp))).find(|(_, r)| *r > 0).ok_or(PerpsError::NoTriggerQuote)?
            };
            // Micro-USDC per contract per minute, for ARM_S, on lots of 0.01 contract.
            let premium = (rate as u128 * c.lots as u128 * (ARM_S / 60) as u128 / 100) as i64;
            let now = Clock::get()?.unix_timestamp;
            c.trigger_price_ppm = now as u32;
            t.collateral = t.collateral.checked_sub(premium).ok_or(PerpsError::Overflow)?;
            let tiers = a.config.tiers();
            let h = t.health(&tiers, &market, a.market.mark_ppm, a.market.cum_funding);
            require!(h.ec >= h.initial, PerpsError::InsufficientMargin);
            let me = t.key();
            require!(owner != me, PerpsError::SplineAccount);
            let mut house = load_makers(ctx.remaining_accounts, &[me])?.into_iter().find(|m| m.key() == owner).ok_or(PerpsError::MissingMaker)?;
            house.collateral += premium;
            house.exit(&crate::ID)?;
            emit!(TriggerArmed { trader: me, id, premium: premium as u64, until: now + ARM_S });
        }
        t.conditionals[slot] = c;
        emit!(ConditionalPlaced { trader: t.key(), id, trigger: c.trigger });
        Ok(())
    }

    /// The spline owner: what arming an event trigger costs on this market, in micro-USDC per
    /// contract per minute, for a home and an away score (0: it doesn't arm them).
    pub fn set_trigger_rates(ctx: Context<SplineOwner>, home: u16, away: u16) -> Result<()> {
        let owner = ctx.accounts.trader.key();
        let mut s = ctx.accounts.splines.load_mut()?;
        let sp = s.splines.iter_mut().find(|x| x.active == 1 && x.owner == owner).ok_or(PerpsError::SplineNotFound)?;
        let (h, w) = (home.to_le_bytes(), away.to_le_bytes());
        sp.trigger_rates = [h[0], h[1], w[0], w[1]];
        Ok(())
    }

    pub fn cancel_conditional(ctx: Context<Trade>, id: u32) -> Result<()> {
        let t = &mut ctx.accounts.trader;
        let c = t.conditionals.iter_mut().find(|c| c.active && c.id == id).ok_or(PerpsError::ConditionalNotFound)?;
        c.active = false;
        Ok(())
    }

    /// Anyone (the keeper does): fire a conditional order whose condition holds. A NextScoreBy
    /// order is cancelled if the other side scored first; anything is cancelled once the Feed is Final.
    /// An event trigger fires the moment its play lands, while the goal guard still holds the Feed
    /// (the keeper sends it in the same transaction as the play), so it fills against the book as
    /// it stood: before the venues reprice. Price triggers (TP/SL) still wait for a Live Feed.
    pub fn trigger_conditional<'info>(ctx: Context<'_, '_, 'info, 'info, Crank<'info>>, id: u32) -> Result<()> {
        let a = &mut *ctx.accounts;
        let market_key = a.market.key();
        let ci = a
            .trader
            .conditionals
            .iter()
            .position(|c| c.active && c.id == id && c.market == market_key)
            .ok_or(PerpsError::ConditionalNotFound)?;
        let c = a.trader.conditionals[ci];
        let f = &a.feed;
        let on_play = !matches!(c.trigger, TRIGGER_TAKE_PROFIT | TRIGGER_STOP_LOSS);
        let expired = on_play && Clock::get()?.unix_timestamp > c.trigger_price_ppm as i64 + ARM_S;
        if f.is_final() || a.market.status != STATUS_OPEN || expired {
            a.trader.conditionals[ci].active = false;
            emit!(ConditionalDone { trader: a.trader.key(), id, fired: false });
            return Ok(());
        }
        let pos_lots = a.trader.find(&market_key).map(|i| a.trader.positions[i].lots).unwrap_or(0);
        let mark = {
            let mut data = a.book.try_borrow_mut_data()?;
            let bk = Book::load(&mut data).map_err(book_err)?;
            refresh_mark(&mut a.market, &bk, f.price_ppm, Clock::get()?.slot)
        };
        let fire = match c.trigger {
            TRIGGER_TAKE_PROFIT | TRIGGER_STOP_LOSS => {
                require!(pos_lots != 0, PerpsError::NotTriggered);
                let tp = c.trigger == TRIGGER_TAKE_PROFIT;
                let long = pos_lots > 0;
                let hit = match (tp, long) {
                    (true, true) => mark >= c.trigger_price_ppm,
                    (false, true) => mark <= c.trigger_price_ppm,
                    (true, false) => mark <= c.trigger_price_ppm,
                    (false, false) => mark >= c.trigger_price_ppm,
                };
                if hit { Fire::Yes } else { Fire::No }
            }
            _ => event_fires(&c, f),
        };
        match fire {
            Fire::No => return err!(PerpsError::NotTriggered),
            Fire::Cancel => {
                a.trader.conditionals[ci].active = false;
                emit!(ConditionalDone { trader: a.trader.key(), id, fired: false });
                return Ok(());
            }
            Fire::Yes => {}
        }
        a.trader.conditionals[ci].active = false;
        let closing = c.trigger == TRIGGER_TAKE_PROFIT || c.trigger == TRIGGER_STOP_LOSS || (c.reduce_only && c.lots == 0);
        let (buy, lots) = if closing { (pos_lots < 0, pos_lots.unsigned_abs()) } else { (c.buy, c.lots) };
        require!(lots > 0, PerpsError::NotTriggered);
        let event = !matches!(c.trigger, TRIGGER_TAKE_PROFIT | TRIGGER_STOP_LOSS);
        require!(!a.feed.is_halted() || c.reduce_only || event, PerpsError::Halted);
        let trader_key = a.trader.key();
        let mut makers = load_makers(ctx.remaining_accounts, &[trader_key])?;
        let mut splines = a.splines.load_mut()?;
        let out = execute(
            Exec {
                cfg: &a.config,
                market: &mut a.market,
                market_key,
                feed: &a.feed,
                book: &a.book,
                splines: &mut splines,
                trader: &mut a.trader,
                trader_key,
                makers: &mut makers,
                slot: Clock::get()?.slot,
            },
            OrderIn {
                buy,
                kind: BookKind::ImmediateOrCancel,
                price_ticks: math::slippage_limit_ticks(buy, mark, c.slippage_ppm),
                lots,
                reduce_only: c.reduce_only,
                min_fill: 0,
                last_valid_slot: 0,
                match_limit: 0,
                self_trade: BookSelfTrade::CancelProvide,
                check_margin: true,
            },
        )?;
        save(&makers)?;
        if out.filled == 0 {
            // Nothing to fill against: never spent. A play trigger stays armed for the next play
            // (until it expires); a take profit or stop loss waits for the next try.
            let f = &a.feed;
            let k = &mut a.trader.conditionals[ci];
            k.active = true;
            if on_play {
                k.play_seq_at = f.play_seq;
                k.score_home_at = f.score_home;
                k.score_away_at = f.score_away;
            }
            emit!(ConditionalMissed { trader: trader_key, id });
            return Ok(());
        }
        emit!(ConditionalDone { trader: trader_key, id, fired: true });
        Ok(())
    }

    // ----- Splines ----------------------------------------------------------------------------

    pub fn register_spline(ctx: Context<SplineOwner>, max_long_lots: u64, max_short_lots: u64, leverage_decrease_bps: u32) -> Result<()> {
        let owner = ctx.accounts.trader.key();
        {
            let mut data = ctx.accounts.book.try_borrow_mut_data()?;
            let bk = Book::load(&mut data).map_err(book_err)?;
            let o = owner.to_bytes();
            require!(bk.count_owner(Side::Bid, &o) + bk.count_owner(Side::Ask, &o) == 0, PerpsError::SplineAccount);
        }
        let mut s = ctx.accounts.splines.load_mut()?;
        require!(!s.splines.iter().any(|x| x.active == 1 && x.owner == owner), PerpsError::SplineAccount);
        let i = s.splines.iter().position(|x| x.active == 0).ok_or(PerpsError::TooManySplines)?;
        let sp = &mut s.splines[i];
        *sp = bytemuck_zeroed();
        sp.owner = owner;
        sp.max_long_lots = max_long_lots;
        sp.max_short_lots = max_short_lots;
        sp.leverage_decrease_bps = leverage_decrease_bps;
        sp.active = 1;
        ctx.accounts.trader.has_spline = true;
        Ok(())
    }

    /// Requote the whole spline in one update: a new mid and up to 10 regions a side.
    pub fn update_spline(ctx: Context<SplineOwner>, mid_ticks: u32, bids: Vec<RegionArgs>, asks: Vec<RegionArgs>) -> Result<()> {
        require!((math::MIN_TICK..=math::MAX_TICK).contains(&mid_ticks), PerpsError::BadPrice);
        require!(bids.len() <= MAX_REGIONS && asks.len() <= MAX_REGIONS, PerpsError::BadParams);
        require!(bids.iter().chain(asks.iter()).all(|r| r.end > r.start), PerpsError::BadParams);
        let slot = Clock::get()?.slot;
        let owner = ctx.accounts.trader.key();
        let mut s = ctx.accounts.splines.load_mut()?;
        let sp = s.splines.iter_mut().find(|x| x.active == 1 && x.owner == owner).ok_or(PerpsError::SplineNotFound)?;
        sp.mid_ticks = mid_ticks;
        let fill = |dst: &mut [Region; MAX_REGIONS], src: &[RegionArgs]| {
            for (i, d) in dst.iter_mut().enumerate() {
                *d = match src.get(i) {
                    Some(r) => Region {
                        start: r.start,
                        end: r.end,
                        density: r.density,
                        filled: 0,
                        hidden_take: r.hidden_take,
                        lifespan_slots: r.lifespan_slots,
                        created_slot: slot,
                    },
                    None => Region::default(),
                };
            }
        };
        fill(&mut sp.bids, &bids);
        fill(&mut sp.asks, &asks);
        sp.n_bid = bids.len() as u8;
        sp.n_ask = asks.len() as u8;
        emit!(SplineUpdated { market: ctx.accounts.market.key(), owner, mid_ticks });
        Ok(())
    }

    pub fn remove_spline(ctx: Context<SplineOwner>) -> Result<()> {
        let owner = ctx.accounts.trader.key();
        let mut s = ctx.accounts.splines.load_mut()?;
        let sp = s.splines.iter_mut().find(|x| x.active == 1 && x.owner == owner).ok_or(PerpsError::SplineNotFound)?;
        *sp = bytemuck_zeroed();
        ctx.accounts.trader.has_spline = false;
        Ok(())
    }

    // ----- Funding ----------------------------------------------------------------------------

    /// Anyone, every minute: sample the premium; once an hour, move the funding accumulator.
    pub fn crank_funding(ctx: Context<Funding>) -> Result<()> {
        let now = Clock::get()?;
        let f = &ctx.accounts.feed;
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_OPEN, PerpsError::MarketClosed);
        let mark = {
            let mut data = ctx.accounts.book.try_borrow_mut_data()?;
            let bk = Book::load(&mut data).map_err(book_err)?;
            refresh_mark(m, &bk, f.price_ppm, now.slot)
        };
        if f.is_live() && now.unix_timestamp - m.last_premium_ts >= PREMIUM_EVERY_S {
            m.premium_sum += math::premium_ppm(mark, f.price_ppm);
            m.premium_samples += 1;
            m.last_premium_ts = now.unix_timestamp;
        }
        if now.unix_timestamp - m.last_funding_ts >= FUNDING_EVERY_S {
            apply_funding(m, f.price_ppm, now.unix_timestamp);
        }
        Ok(())
    }

    // ----- Risk -------------------------------------------------------------------------------

    /// Anyone, against an account at tier 2 or worse: cancel its risk-increasing orders here.
    pub fn cancel_risky_orders(ctx: Context<Crank>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.feed.is_live(), PerpsError::Halted);
        let market_key = a.market.key();
        let tier = current_tier(&a.config, &mut a.market, &a.feed, &a.book, &a.trader)?;
        require!(tier >= 2, PerpsError::NotLiquidatable);
        let owner = a.trader.key().to_bytes();
        let removed = cancel_owned(&a.book, &owner, |o| o.tag & TAG_REDUCE_ONLY == 0)?;
        release(&mut a.trader, &market_key, &removed);
        Ok(())
    }

    /// Anyone, against an account at tier 3 or worse: cancel its orders, then close up to `lots`
    /// through the book (each step capped at 10% of the depth near the mark). The 1% fee goes
    /// half to the caller and half to the backstop. Never while the Feed is halted.
    pub fn liquidate<'info>(ctx: Context<'_, '_, 'info, 'info, Liquidate<'info>>, lots: u64) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.feed.is_live() && a.market.status == STATUS_OPEN, PerpsError::Halted);
        check_not_covered(&mut a.trader, a.market.params.taker_fee_ppm)?;
        let market_key = a.market.key();
        let trader_key = a.trader.key();
        let owner = trader_key.to_bytes();
        let removed = cancel_owned(&a.book, &owner, |_| true)?;
        release(&mut a.trader, &market_key, &removed);
        let i = a.trader.find(&market_key).ok_or(PerpsError::NoPosition)?;
        let cum = a.market.cum_funding;
        a.trader.settle_funding(i, cum);
        let tiers = a.config.tiers();
        let (mark, depth_cap) = {
            let mut data = a.book.try_borrow_mut_data()?;
            let bk = Book::load(&mut data).map_err(book_err)?;
            let mark = refresh_mark(&mut a.market, &bk, a.feed.price_ppm, Clock::get()?.slot);
            let mt = mark / TICK_PPM;
            let side = if a.trader.positions[i].lots > 0 { Side::Bid } else { Side::Ask };
            let depth = bk.depth(side, mt.saturating_sub(LIQ_DEPTH_TICKS), mt + LIQ_DEPTH_TICKS);
            (mark, (depth / 10).max(1))
        };
        let before = a.trader.health(&tiers, &market_key, mark, cum);
        require!(before.tier() >= 3, PerpsError::NotLiquidatable);
        let held = a.trader.positions[i].lots;
        require!(held != 0, PerpsError::NoPosition);
        let close = lots.min(held.unsigned_abs()).min(depth_cap);
        let mut makers = load_makers(ctx.remaining_accounts, &[trader_key, a.backstop.key()])?;
        let out = {
            let mut splines = a.splines.load_mut()?;
            execute(
                Exec {
                    cfg: &a.config,
                    market: &mut a.market,
                    market_key,
                    feed: &a.feed,
                    book: &a.book,
                    splines: &mut splines,
                    trader: &mut a.trader,
                    trader_key,
                    makers: &mut makers,
                    slot: Clock::get()?.slot,
                },
                OrderIn {
                    buy: held < 0,
                    kind: BookKind::Market,
                    price_ticks: 0,
                    lots: close,
                    reduce_only: true,
                    min_fill: 0,
                    last_valid_slot: 0,
                    match_limit: 0,
                    self_trade: BookSelfTrade::CancelProvide,
                    check_margin: false,
                },
            )?
        };
        save(&makers)?;
        require!(out.filled > 0, PerpsError::NoLiquidity);
        let liq_fee = fee(out.notional, a.market.params.liq_fee_ppm);
        a.trader.collateral -= liq_fee as i64;
        let to_caller = (liq_fee / 2) as u64;
        a.backstop.collateral += (liq_fee - to_caller as i128) as i64;
        let mark_after = a.market.mark_ppm;
        let after = a.trader.health(&tiers, &market_key, mark_after, a.market.cum_funding);
        let closed = a.trader.find(&market_key).map(|j| a.trader.positions[j].lots == 0).unwrap_or(true);
        require!(closed || after.ec - after.maintenance() > before.ec - before.maintenance(), PerpsError::LiquidationDidNotHelp);
        a.trader.cleanup();
        if to_caller > 0 {
            vault_out(&a.config, &a.vault, &a.caller_usdc, &a.token_program, to_caller)?;
        }
        emit!(Liquidated { trader: trader_key, market: market_key, lots: out.filled, fee: liq_fee as u64, step: 3 });
        Ok(())
    }

    /// Anyone, against an account at tier 4 or worse: its position here and its remaining
    /// collateral move to the backstop account at the mark.
    pub fn backstop(ctx: Context<Backstop>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.feed.is_live() && a.market.status == STATUS_OPEN, PerpsError::Halted);
        check_not_covered(&mut a.trader, a.market.params.taker_fee_ppm)?;
        let market_key = a.market.key();
        let owner = a.trader.key().to_bytes();
        let removed = cancel_owned(&a.book, &owner, |_| true)?;
        release(&mut a.trader, &market_key, &removed);
        let tier = current_tier(&a.config, &mut a.market, &a.feed, &a.book, &a.trader)?;
        require!(tier >= 4, PerpsError::NotLiquidatable);
        let mark = a.market.mark_ppm;
        let cum = a.market.cum_funding;
        let i = a.trader.find(&market_key).ok_or(PerpsError::NoPosition)?;
        a.trader.settle_funding(i, cum);
        let lots = a.trader.positions[i].lots;
        require!(lots != 0, PerpsError::NoPosition);
        let pnl = a.trader.positions[i].apply(lots < 0, lots.unsigned_abs(), mark);
        a.trader.collateral += pnl as i64;
        let j = a.backstop.slot_for(market_key, cum)?;
        a.backstop.settle_funding(j, cum);
        let was = a.backstop.positions[j].lots;
        let pnl_b = a.backstop.positions[j].apply(lots > 0, lots.unsigned_abs(), mark);
        a.backstop.collateral += pnl_b as i64;
        a.backstop.positions[j].last_mark_ppm = mark;
        let now = a.backstop.positions[j].lots;
        a.market.open_positions = track(a.market.open_positions, lots, 0);
        a.market.open_positions = track(a.market.open_positions, was, now);
        a.backstop.collateral += a.trader.collateral;
        a.trader.collateral = 0;
        a.trader.cancel_conditionals(&market_key);
        a.trader.cleanup();
        a.backstop.cleanup();
        emit!(Liquidated { trader: a.trader.key(), market: market_key, lots: lots.unsigned_abs(), fee: 0, step: 4 });
        Ok(())
    }

    /// Anyone: close a tier-5 account's position (or any underwater one once the backstop is
    /// negative) against a profitable trader on the other side, at the mark. The keeper picks the
    /// winner by unrealised PnL times leverage.
    pub fn adl(ctx: Context<Adl>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.feed.is_live() && a.market.status == STATUS_OPEN, PerpsError::Halted);
        require_keys_neq!(a.loser.key(), a.winner.key(), PerpsError::BadParams);
        let market_key = a.market.key();
        let tier = current_tier(&a.config, &mut a.market, &a.feed, &a.book, &a.loser)?;
        require!(tier >= 5 || (tier >= 4 && a.backstop.collateral < 0), PerpsError::NotLiquidatable);
        let mark = a.market.mark_ppm;
        let cum = a.market.cum_funding;
        let li = a.loser.find(&market_key).ok_or(PerpsError::NoPosition)?;
        let wi = a.winner.find(&market_key).ok_or(PerpsError::NoPosition)?;
        a.loser.settle_funding(li, cum);
        a.winner.settle_funding(wi, cum);
        let (l, w) = (a.loser.positions[li].lots, a.winner.positions[wi].lots);
        require!(l != 0 && w != 0 && (l > 0) != (w > 0), PerpsError::BadParams);
        require!(a.winner.positions[wi].pos().upnl(mark) > 0, PerpsError::BadParams);
        let q = l.unsigned_abs().min(w.unsigned_abs());
        let pl = a.loser.positions[li].apply(l < 0, q, mark);
        let pw = a.winner.positions[wi].apply(w < 0, q, mark);
        a.loser.collateral += pl as i64;
        a.winner.collateral += pw as i64;
        a.market.open_positions = track(a.market.open_positions, l, a.loser.positions[li].lots);
        a.market.open_positions = track(a.market.open_positions, w, a.winner.positions[wi].lots);
        a.loser.cleanup();
        a.winner.cleanup();
        emit!(Deleveraged { loser: a.loser.key(), winner: a.winner.key(), market: market_key, lots: q, price_ppm: mark });
        Ok(())
    }

    // ----- Settlement -------------------------------------------------------------------------

    /// Anyone, after the Feed is Final: cancel every order and spline, settle funding a last time.
    pub fn settle_market(ctx: Context<SettleMarket>) -> Result<()> {
        let f = &ctx.accounts.feed;
        require!(f.is_final(), PerpsError::NotFinal);
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_OPEN, PerpsError::MarketClosed);
        let now = Clock::get()?.unix_timestamp;
        if m.premium_samples > 0 {
            let mark = m.mark_ppm;
            apply_funding(m, mark, now);
        }
        m.final_ppm = f.final_ppm;
        m.mark_ppm = f.final_ppm;
        m.status = if m.open_positions == 0 { STATUS_SETTLED } else { STATUS_SETTLING };
        {
            let mut data = ctx.accounts.book.try_borrow_mut_data()?;
            Book::load(&mut data).map_err(book_err)?.clear();
        }
        let mut s = ctx.accounts.splines.load_mut()?;
        for sp in s.splines.iter_mut() {
            sp.n_bid = 0;
            sp.n_ask = 0;
        }
        emit!(MarketSettled { market: m.key(), final_ppm: m.final_ppm });
        Ok(())
    }

    /// Anyone: close one account's position at the final price (0 or $1 a contract). A shortfall
    /// goes to the backstop.
    pub fn settle_position(ctx: Context<SettlePosition>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.market.status != STATUS_OPEN, PerpsError::NotFinal);
        let market_key = a.market.key();
        let i = a.trader.find(&market_key).ok_or(PerpsError::NoPosition)?;
        let cum = a.market.cum_funding;
        a.trader.settle_funding(i, cum);
        let lots = a.trader.positions[i].lots;
        let final_ppm = a.market.final_ppm;
        let pnl = a.trader.positions[i].apply(lots < 0, lots.unsigned_abs(), final_ppm);
        a.trader.collateral += pnl as i64;
        a.trader.positions[i] = Position::default();
        a.trader.cancel_conditionals(&market_key);
        a.trader.covered = false;
        a.market.open_positions = track(a.market.open_positions, lots, 0);
        if a.market.open_positions == 0 {
            a.market.status = STATUS_SETTLED;
        }
        if a.trader.collateral < 0 && a.trader.open_positions() == 0 && a.trader.key() != a.backstop.key() {
            a.backstop.collateral += a.trader.collateral;
            a.trader.collateral = 0;
        }
        emit!(PositionSettled { trader: a.trader.key(), market: market_key, lots, final_ppm, pnl: pnl as i64 });
        Ok(())
    }
}

// =============================================================================================
// Order execution, shared by place_order, liquidate and trigger_conditional

pub struct Exec<'a, 'info> {
    pub cfg: &'a PerpsConfig,
    pub market: &'a mut PerpMarket,
    pub market_key: Pubkey,
    pub feed: &'a Feed,
    pub book: &'a UncheckedAccount<'info>,
    pub splines: &'a mut Splines,
    pub trader: &'a mut Trader,
    pub trader_key: Pubkey,
    pub makers: &'a mut Vec<Account<'info, Trader>>,
    pub slot: u64,
}

pub struct OrderIn {
    pub buy: bool,
    pub kind: BookKind,
    pub price_ticks: u32,
    pub lots: u64,
    pub reduce_only: bool,
    pub min_fill: u64,
    pub last_valid_slot: u64,
    pub match_limit: u32,
    pub self_trade: BookSelfTrade,
    pub check_margin: bool,
}

pub struct ExecOut {
    pub filled: u64,
    pub notional: i128,
}

fn execute(e: Exec, o: OrderIn) -> Result<ExecOut> {
    let index = e.feed.price_ppm;
    let cum = e.market.cum_funding;
    let params = e.market.params;
    let i = e.trader.slot_for(e.market_key, cum)?;
    e.trader.settle_funding(i, cum);
    let before = e.trader.positions[i].lots;

    let mut lots = o.lots;
    if o.reduce_only {
        require!(before != 0 && (before > 0) != o.buy, PerpsError::ReduceOnly);
        lots = lots.min(before.unsigned_abs());
    }
    require!(lots > 0, PerpsError::BadParams);

    let idx_t = index / TICK_PPM;
    let band_w = e.cfg.band_ticks();
    let band = (idx_t.saturating_sub(band_w).max(math::MIN_TICK), (idx_t + band_w).min(math::MAX_TICK));
    if matches!(o.kind, BookKind::Limit | BookKind::PostOnly) {
        require!(o.price_ticks >= band.0 && o.price_ticks <= band.1, PerpsError::OutsideBand);
    }

    let owners: Vec<[u8; 32]> = e.makers.iter().map(|m| m.key().to_bytes()).collect();
    let mut spline_lots = [None; MAX_SPLINES];
    for (k, sp) in e.splines.splines.iter().enumerate() {
        if sp.active == 1 {
            if let Some(m) = e.makers.iter().find(|m| m.key() == sp.owner) {
                spline_lots[k] = Some(m.find(&e.market_key).map(|j| m.positions[j].lots).unwrap_or(0));
            }
        }
    }

    let mut data = e.book.try_borrow_mut_data()?;
    let mut bk = Book::load(&mut data).map_err(book_err)?;
    require!(bk.market() == e.market_key.to_bytes(), PerpsError::BadBook);
    refresh_mark(e.market, &bk, index, e.slot);

    let order = NewOrder {
        owner: e.trader_key.to_bytes(),
        side: if o.buy { Side::Bid } else { Side::Ask },
        kind: o.kind,
        price: o.price_ticks,
        lots,
        min_fill_lots: o.min_fill,
        last_valid_slot: o.last_valid_slot,
        match_limit: o.match_limit,
        self_trade: o.self_trade,
        tag: if o.reduce_only { TAG_REDUCE_ONLY } else { 0 },
    };
    let res = {
        let mut env = PerpEnv { taker: e.trader_key.to_bytes(), owners: &owners, splines: e.splines, spline_lots, slot: e.slot };
        bk.place(&order, e.slot, band, &mut env).map_err(book_err)?
    };

    let mut out = ExecOut { filled: res.filled_lots, notional: 0 };
    let mut fees: i128 = 0;
    for f in &res.fills {
        let price = f.price * TICK_PPM;
        let n = notional(f.lots, price);
        out.notional += n;
        let pnl = e.trader.positions[i].apply(o.buy, f.lots, price);
        let tf = fee(n, params.taker_fee_ppm);
        e.trader.collateral += (pnl - tf) as i64;
        fees += tf;

        let m = e.makers.iter_mut().find(|m| m.key().to_bytes() == f.maker).ok_or(PerpsError::MissingMaker)?;
        let j = m.slot_for(e.market_key, cum)?;
        m.settle_funding(j, cum);
        let was = m.positions[j].lots;
        let pnl = m.positions[j].apply(!o.buy, f.lots, price);
        let mut mf = 0;
        if !f.external {
            mf = fee(n, params.maker_fee_ppm);
            if f.maker_tag & TAG_REDUCE_ONLY == 0 {
                let p = &mut m.positions[j];
                // The maker rested on the other side of the taker.
                if o.buy {
                    p.ask_lots = p.ask_lots.saturating_sub(f.lots);
                } else {
                    p.bid_lots = p.bid_lots.saturating_sub(f.lots);
                }
            }
        }
        m.collateral += (pnl - mf) as i64;
        fees += mf;
        let now = m.positions[j].lots;
        e.market.open_positions = track(e.market.open_positions, was, now);
        if was != 0 && (now == 0 || (now > 0) != (was > 0)) {
            m.cancel_tpsl(&e.market_key);
        }
        emit!(PerpFill {
            market: e.market_key,
            taker: e.trader_key,
            maker: m.key(),
            price_ticks: f.price,
            lots: f.lots,
            taker_buy: o.buy,
            external: f.external,
        });
    }
    for r in &res.removed {
        if r.order.tag & TAG_REDUCE_ONLY != 0 {
            continue;
        }
        let t: &mut Trader = if r.order.owner == e.trader_key.to_bytes() {
            &mut *e.trader
        } else {
            e.makers.iter_mut().find(|m| m.key().to_bytes() == r.order.owner).ok_or(PerpsError::MissingMaker)?
        };
        if let Some(j) = t.find(&e.market_key) {
            let p = &mut t.positions[j];
            match r.side {
                Side::Bid => p.bid_lots = p.bid_lots.saturating_sub(r.order.lots),
                Side::Ask => p.ask_lots = p.ask_lots.saturating_sub(r.order.lots),
            }
        }
    }
    if let Some(p) = res.posted {
        if !o.reduce_only {
            let pos = &mut e.trader.positions[i];
            if o.buy {
                pos.bid_lots += p.lots;
            } else {
                pos.ask_lots += p.lots;
            }
        }
        emit!(OrderRested { market: e.market_key, trader: e.trader_key, order_id: p.order_id, buy: o.buy, price_ticks: p.price, lots: p.lots });
    }
    e.market.fees_accrued += fees as u64;

    let after = e.trader.positions[i].lots;
    e.market.open_positions = track(e.market.open_positions, before, after);
    if before != 0 && (after == 0 || (after > 0) != (before > 0)) {
        e.trader.cancel_tpsl(&e.market_key);
    }
    let mark = refresh_mark(e.market, &bk, index, e.slot);
    drop(bk);
    drop(data);
    e.trader.positions[i].last_mark_ppm = mark;
    for m in e.makers.iter_mut() {
        if let Some(j) = m.find(&e.market_key) {
            m.positions[j].last_mark_ppm = mark;
        }
    }

    if o.check_margin {
        let h = e.trader.health(&e.cfg.tiers(), &e.market_key, mark, cum);
        if h.tier() != 0 {
            let adds = after.unsigned_abs() > before.unsigned_abs() || (res.posted.is_some() && !o.reduce_only);
            require!(!adds, PerpsError::InsufficientMargin);
        }
    }
    e.trader.cleanup();
    for m in e.makers.iter_mut() {
        m.cleanup();
    }
    Ok(out)
}

/// Book access for matching: which makers can be settled, and spline liquidity.
struct PerpEnv<'a> {
    taker: [u8; 32],
    owners: &'a [[u8; 32]],
    splines: &'a mut Splines,
    /// Each spline owner's position in this market, if the owner's account was passed.
    spline_lots: [Option<i64>; MAX_SPLINES],
    slot: u64,
}

impl PerpEnv<'_> {
    /// Lots a spline can still take on this side before its position limit.
    fn cap(&self, k: usize, resting: Side) -> u64 {
        let Some(lots) = self.spline_lots[k] else { return 0 };
        let s = &self.splines.splines[k];
        let room = match resting {
            // The spline sells: it may go down to -max_short.
            Side::Ask => s.max_short_lots as i128 + lots as i128,
            Side::Bid => s.max_long_lots as i128 - lots as i128,
        };
        room.max(0) as u64
    }

    fn regions(s: &Spline, resting: Side) -> &[Region] {
        match resting {
            Side::Ask => &s.asks[..s.n_ask as usize],
            Side::Bid => &s.bids[..s.n_bid as usize],
        }
    }

    /// The price of a region's next tick, and the lots left at it.
    fn region_top(s: &Spline, r: &Region, resting: Side, slot: u64) -> Option<(u32, u64)> {
        if r.density == 0 || (r.lifespan_slots != 0 && slot > r.created_slot + r.lifespan_slots) {
            return None;
        }
        let size = (r.end - r.start) as u64 * r.density;
        if r.filled >= size {
            return None;
        }
        let off = r.start + (r.filled / r.density) as u32;
        let left = r.density - r.filled % r.density;
        let price = match resting {
            Side::Ask => s.mid_ticks.checked_add(off)?,
            Side::Bid => s.mid_ticks.checked_sub(off)?,
        };
        (math::MIN_TICK..=math::MAX_TICK).contains(&price).then_some((price, left))
    }

    fn avail_at(&self, k: usize, resting: Side, price: u32) -> u64 {
        let s = &self.splines.splines[k];
        let at: u64 = Self::regions(s, resting)
            .iter()
            .filter_map(|r| Self::region_top(s, r, resting, self.slot))
            .filter(|(p, _)| *p == price)
            .map(|(_, l)| l)
            .sum();
        at.min(self.cap(k, resting))
    }
}

impl MatchEnv for PerpEnv<'_> {
    fn can_touch(&mut self, o: &Order) -> bool {
        o.owner == self.taker || self.owners.contains(&o.owner)
    }

    fn ext_best(&mut self, resting: Side) -> Option<u32> {
        let mut best: Option<u32> = None;
        for k in 0..MAX_SPLINES {
            if self.cap(k, resting) == 0 || self.splines.splines[k].owner.to_bytes() == self.taker {
                continue;
            }
            let s = &self.splines.splines[k];
            for r in Self::regions(s, resting) {
                if let Some((p, _)) = Self::region_top(s, r, resting, self.slot) {
                    best = Some(match (best, resting) {
                        (None, _) => p,
                        (Some(b), Side::Ask) => b.min(p),
                        (Some(b), Side::Bid) => b.max(p),
                    });
                }
            }
        }
        best
    }

    /// Splines at one price share a fill in proportion to their size, rounded down, with the dust
    /// going in order.
    fn ext_take(&mut self, resting: Side, price: u32, lots: u64) -> Vec<ExtFill> {
        let mut avail = [0u64; MAX_SPLINES];
        for (k, a) in avail.iter_mut().enumerate() {
            if self.splines.splines[k].owner.to_bytes() != self.taker {
                *a = self.avail_at(k, resting, price);
            }
        }
        let total: u64 = avail.iter().sum();
        if total == 0 {
            return Vec::new();
        }
        let take = lots.min(total);
        let mut share = [0u64; MAX_SPLINES];
        for k in 0..MAX_SPLINES {
            share[k] = (take as u128 * avail[k] as u128 / total as u128) as u64;
        }
        let mut dust = take - share.iter().sum::<u64>();
        for k in 0..MAX_SPLINES {
            let d = dust.min(avail[k] - share[k]);
            share[k] += d;
            dust -= d;
        }
        let mut out = Vec::new();
        for k in 0..MAX_SPLINES {
            if share[k] == 0 {
                continue;
            }
            let mut need = share[k];
            let slot = self.slot;
            let s = &mut self.splines.splines[k];
            let n = match resting {
                Side::Ask => s.n_ask as usize,
                Side::Bid => s.n_bid as usize,
            };
            for ri in 0..n {
                if need == 0 {
                    break;
                }
                let r = match resting {
                    Side::Ask => s.asks[ri],
                    Side::Bid => s.bids[ri],
                };
                if let Some((p, left)) = Self::region_top(s, &r, resting, slot) {
                    if p == price {
                        let t = need.min(left);
                        match resting {
                            Side::Ask => s.asks[ri].filled += t,
                            Side::Bid => s.bids[ri].filled += t,
                        }
                        need -= t;
                    }
                }
            }
            let got = share[k] - need;
            if let Some(l) = self.spline_lots[k].as_mut() {
                *l += if resting == Side::Ask { -(got as i64) } else { got as i64 };
            }
            if got > 0 {
                out.push(ExtFill { maker: self.splines.splines[k].owner.to_bytes(), lots: got });
            }
        }
        out
    }
}

// =============================================================================================
// Helpers

enum Fire {
    Yes,
    No,
    Cancel,
}

/// Whether an event-triggered order fires on what the Feed shows now. Only plays after the order
/// was placed count.
fn event_fires(c: &Conditional, f: &Feed) -> Fire {
    if f.play_seq <= c.play_seq_at {
        return Fire::No;
    }
    let home = f.score_home > c.score_home_at;
    let away = f.score_away > c.score_away_at;
    let yes = |b: bool| if b { Fire::Yes } else { Fire::No };
    match c.trigger {
        TRIGGER_HOME_SCORES => yes(home),
        TRIGGER_AWAY_SCORES => yes(away),
        TRIGGER_NEXT_SCORE_BY => {
            let want_away = c.param_a == 1;
            match (home, away) {
                (false, false) => Fire::No,
                (true, false) => if want_away { Fire::Cancel } else { Fire::Yes },
                (false, true) => if want_away { Fire::Yes } else { Fire::Cancel },
                // Both scored before anyone triggered it: the last play decides who was first
                // only if it is the side that didn't score last, so it's ambiguous: cancel.
                (true, true) => Fire::Cancel,
            }
        }
        TRIGGER_PERIOD_ENDS => {
            let n = c.param_a as u8;
            yes(f.period > n || (f.period == n && f.last_play == feed::PLAY_PERIOD_ENDED))
        }
        TRIGGER_SCORE_IS => yes(f.score_home == c.param_a && f.score_away == c.param_b),
        _ => Fire::No,
    }
}

fn refresh_mark(m: &mut PerpMarket, bk: &Book, index: u32, slot: u64) -> u32 {
    let bb = bk.best_price(Side::Bid).map(|t| t * TICK_PPM);
    let ba = bk.best_price(Side::Ask).map(|t| t * TICK_PPM);
    let last = (bk.header.last_trade_price != 0).then(|| bk.header.last_trade_price * TICK_PPM);
    if let (Some(b), Some(a)) = (bb, ba) {
        let mid = (b as i128 + a as i128) / 2;
        let dt = slot.saturating_sub(m.ema_slot);
        m.basis_ema = math::ema(m.basis_ema as i128, mid - index as i128, dt) as i64;
    }
    m.ema_slot = slot;
    m.mark_ppm = math::mark_ppm(index, bb, ba, last, m.basis_ema as i128);
    m.mark_ppm
}

fn apply_funding(m: &mut PerpMarket, index: u32, now: i64) {
    if m.premium_samples > 0 {
        let avg = m.premium_sum / m.premium_samples as i64;
        let p = m.params;
        let hourly = math::hourly_funding_ppm(
            avg,
            p.funding_interest_ppm as i64,
            p.funding_clamp_ppm as i64,
            p.funding_cap_hourly_ppm as i64,
        );
        m.cum_funding += math::funding_step(index, hourly);
        m.last_hourly_rate_ppm = hourly;
        emit!(FundingPaid { feed: m.feed, hourly_rate_ppm: hourly, cum_funding: m.cum_funding });
    }
    m.premium_sum = 0;
    m.premium_samples = 0;
    m.last_funding_ts = now;
}

/// The account's risk tier in this market at a freshly computed mark.
fn current_tier(cfg: &PerpsConfig, m: &mut Account<PerpMarket>, f: &Feed, book: &UncheckedAccount, t: &Trader) -> Result<u8> {
    let mut data = book.try_borrow_mut_data()?;
    let bk = Book::load(&mut data).map_err(book_err)?;
    let key = m.key();
    let mark = refresh_mark(m, &bk, f.price_ppm, Clock::get()?.slot);
    Ok(t.health(&cfg.tiers(), &key, mark, m.cum_funding).tier())
}

fn check_not_covered(t: &mut Trader, fee_ppm: u32) -> Result<()> {
    if t.covered {
        require!(!t.is_covered(fee_ppm), PerpsError::Covered);
        // Funding wore the buffer away: normal margin rules apply again.
        t.covered = false;
    }
    Ok(())
}

/// Count of open positions in a market, moved by one position going from `was` to `now`.
fn track(open: u32, was: i64, now: i64) -> u32 {
    match (was != 0, now != 0) {
        (false, true) => open + 1,
        (true, false) => open.saturating_sub(1),
        _ => open,
    }
}

fn cancel_owned(book: &UncheckedAccount, owner: &[u8; 32], pick: impl Fn(&Order) -> bool) -> Result<Vec<(Side, Order)>> {
    let mut data = book.try_borrow_mut_data()?;
    let mut bk = Book::load(&mut data).map_err(book_err)?;
    Ok(bk.cancel_where(|_, o| &o.owner == owner && pick(o)).into_iter().map(|r| (r.side, r.order)).collect())
}

/// Take cancelled orders out of the owner's margin bookkeeping.
fn release(t: &mut Trader, market: &Pubkey, removed: &[(Side, Order)]) {
    if let Some(j) = t.find(market) {
        for (side, o) in removed {
            if o.tag & TAG_REDUCE_ONLY != 0 {
                continue;
            }
            let p = &mut t.positions[j];
            match side {
                Side::Bid => p.bid_lots = p.bid_lots.saturating_sub(o.lots),
                Side::Ask => p.ask_lots = p.ask_lots.saturating_sub(o.lots),
            }
        }
    }
    for (_, o) in removed {
        emit!(OrderCancelled { market: *market, order_id: o.order_id, lots: o.lots });
    }
    t.cleanup();
}

fn load_makers<'info>(rem: &'info [AccountInfo<'info>], skip: &[Pubkey]) -> Result<Vec<Account<'info, Trader>>> {
    let mut v: Vec<Account<'info, Trader>> = Vec::new();
    for ai in rem {
        if skip.contains(ai.key) || ai.key == &RELAYER || v.iter().any(|m| m.key() == *ai.key) {
            continue;
        }
        v.push(Account::try_from(ai)?);
    }
    Ok(v)
}

/// The relay co-signed this transaction (see `RELAYER`).
fn relayed(rem: &[AccountInfo]) -> bool {
    rem.iter().any(|a| a.key == &RELAYER && a.is_signer)
}

fn save(makers: &[Account<Trader>]) -> Result<()> {
    for m in makers {
        m.exit(&crate::ID)?;
    }
    Ok(())
}

fn vault_out<'info>(
    cfg: &Account<'info, PerpsConfig>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    tp: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[b"config", &[cfg.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            tp.to_account_info(),
            Transfer { from: vault.to_account_info(), to: to.to_account_info(), authority: cfg.to_account_info() },
            &[seeds],
        ),
        amount,
    )
}

fn bytemuck_zeroed<T: Copy>() -> T {
    // Safe for the zero_copy types here: all-zero bytes are a valid value for every field.
    unsafe { core::mem::zeroed() }
}

fn book_err(e: BookError) -> Error {
    match e {
        BookError::BadAccount | BookError::AlreadyInitialized => PerpsError::BadBook,
        BookError::BookFull => PerpsError::BookFull,
        BookError::TooManyOrders => PerpsError::TooManyOrders,
        BookError::PostOnlyWouldCross => PerpsError::PostOnlyWouldCross,
        BookError::FillOrKillNotFilled => PerpsError::FillOrKillNotFilled,
        BookError::SelfTradeAbort => PerpsError::SelfTrade,
        BookError::ZeroSize | BookError::BadPrice => PerpsError::BadPrice,
    }
    .into()
}

// =============================================================================================
// Instruction arguments

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OrderSide {
    Buy,
    Sell,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OrderType {
    Limit,
    PostOnly,
    ImmediateOrCancel,
    FillOrKill,
    Market,
}

impl From<OrderType> for BookKind {
    fn from(k: OrderType) -> Self {
        match k {
            OrderType::Limit => BookKind::Limit,
            OrderType::PostOnly => BookKind::PostOnly,
            OrderType::ImmediateOrCancel => BookKind::ImmediateOrCancel,
            OrderType::FillOrKill => BookKind::FillOrKill,
            OrderType::Market => BookKind::Market,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum SelfTradeMode {
    Abort,
    CancelProvide,
    DecrementTake,
}

impl From<SelfTradeMode> for BookSelfTrade {
    fn from(s: SelfTradeMode) -> Self {
        match s {
            SelfTradeMode::Abort => BookSelfTrade::Abort,
            SelfTradeMode::CancelProvide => BookSelfTrade::CancelProvide,
            SelfTradeMode::DecrementTake => BookSelfTrade::DecrementTake,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct PlaceOrderArgs {
    pub side: OrderSide,
    /// 0.1 cent ticks, 1..=999. Ignored for Market.
    pub price_ticks: u32,
    /// Lots of 0.01 contract.
    pub lots: u64,
    pub kind: OrderType,
    pub reduce_only: bool,
    pub min_fill_lots: u64,
    pub last_valid_slot: u64,
    pub match_limit: u32,
    pub self_trade: SelfTradeMode,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Trigger {
    TakeProfit { price_ppm: u32 },
    StopLoss { price_ppm: u32 },
    HomeScores,
    AwayScores,
    NextScoreBy { away: bool },
    PeriodEnds { period: u8 },
    ScoreIs { home: u16, away: u16 },
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct ConditionalArgs {
    pub trigger: Trigger,
    /// For event triggers that open or add. Ignored by TP/SL, which always close.
    pub side: OrderSide,
    /// 0 with `reduce_only` closes the whole position.
    pub lots: u64,
    /// 0 = default (TP 0.25%, SL and events 10%).
    pub slippage_ppm: u32,
    pub reduce_only: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct RegionArgs {
    pub start: u32,
    pub end: u32,
    pub density: u64,
    pub hidden_take: u64,
    pub lifespan_slots: u64,
}

// =============================================================================================
// Accounts

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + PerpsConfig::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Box<Account<'info, PerpsConfig>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(token::mint = mint)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = admin, seeds = [b"vault"], bump, token::mint = mint, token::authority = config)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, PerpsConfig>>,
}

#[derive(Accounts)]
pub struct AddMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, PerpsConfig>>,
    pub feed: Box<Account<'info, Feed>>,
    #[account(init, payer = admin, space = 8 + PerpMarket::INIT_SPACE, seeds = [b"market", feed.key().as_ref()], bump)]
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(init, payer = admin, space = 8 + core::mem::size_of::<Splines>(), seeds = [b"splines", market.key().as_ref()], bump)]
    pub splines: AccountLoader<'info, Splines>,
    /// CHECK: a zeroed account owned by this program; checked and initialised in the handler.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminMarket<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut)]
    pub market: Box<Account<'info, PerpMarket>>,
}

#[derive(Accounts)]
pub struct WithdrawFees<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin, has_one = vault, has_one = treasury)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut)]
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(portfolio: u8, subaccount: u8)]
pub struct CreateTrader<'info> {
    pub authority: Signer<'info>,
    /// Funds the rent: the owner, or a fee payer such as Kora.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init, payer = payer, space = 8 + Trader::INIT_SPACE,
        seeds = [b"trader", authority.key().as_ref(), &[portfolio], &[subaccount]], bump,
    )]
    pub trader: Box<Account<'info, Trader>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(subaccount: u8)]
pub struct CreateIsolated<'info> {
    #[account(constraint = signer.key() == cross.authority || signer.key() == cross.position_authority @ PerpsError::Unauthorized)]
    pub signer: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(constraint = cross.subaccount == 0 @ PerpsError::BadParams)]
    pub cross: Box<Account<'info, Trader>>,
    #[account(
        init, payer = payer, space = 8 + Trader::INIT_SPACE,
        seeds = [b"trader", cross.authority.as_ref(), &[cross.portfolio], &[subaccount]], bump,
    )]
    pub isolated: Box<Account<'info, Trader>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DepositTo<'info> {
    pub depositor: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = vault)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut)]
    pub trader: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.mint, token::authority = depositor)]
    pub source: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SwingPay<'info> {
    pub actor: Signer<'info>,
    /// CHECK: a Swing market. It can only sign through the Swing program, so its signature proves
    /// the call came from there.
    #[account(signer, owner = SWING_PROGRAM @ PerpsError::Unauthorized)]
    pub swing_market: UncheckedAccount<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = vault)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(
        mut,
        constraint = trader.subaccount == 0 && (actor.key() == trader.authority || actor.key() == trader.position_authority) @ PerpsError::Unauthorized,
    )]
    pub trader: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.mint, token::authority = swing_market)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Owner<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub trader: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct Funds<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = vault)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut, has_one = authority)]
    pub trader: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.mint, token::authority = authority)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct FundIsolated<'info> {
    /// The owner or the cross account's trading key: the money only moves between the owner's accounts.
    pub authority: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(
        mut,
        constraint = authority.key() == cross.authority || authority.key() == cross.position_authority @ PerpsError::Unauthorized,
        constraint = cross.subaccount == 0 @ PerpsError::BadParams,
    )]
    pub cross: Box<Account<'info, Trader>>,
    #[account(
        mut,
        constraint = isolated.authority == cross.authority @ PerpsError::Unauthorized,
        constraint = isolated.subaccount > 0 && isolated.portfolio == cross.portfolio @ PerpsError::BadParams,
    )]
    pub isolated: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct SweepIsolated<'info> {
    pub caller: Signer<'info>,
    #[account(mut, constraint = cross.subaccount == 0 && cross.authority == isolated.authority @ PerpsError::BadParams)]
    pub cross: Box<Account<'info, Trader>>,
    #[account(mut, constraint = isolated.subaccount > 0 && isolated.portfolio == cross.portfolio @ PerpsError::BadParams)]
    pub isolated: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct MarkCovered<'info> {
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(mut)]
    pub trader: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut, has_one = feed, has_one = book, has_one = splines)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one` and the book header.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub splines: AccountLoader<'info, Splines>,
    /// The owner, or the key the owner handed trading to (a one-tap session key): either may trade.
    #[account(mut, constraint = trader.position_authority == signer.key() || trader.authority == signer.key() @ PerpsError::Unauthorized)]
    pub trader: Box<Account<'info, Trader>>,
}

/// Permissionless actions on someone else's trader account.
#[derive(Accounts)]
pub struct Crank<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut, has_one = feed, has_one = book, has_one = splines)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub splines: AccountLoader<'info, Splines>,
    #[account(mut)]
    pub trader: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct Liquidate<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = vault, has_one = backstop)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut, has_one = feed, has_one = book, has_one = splines)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub splines: AccountLoader<'info, Splines>,
    #[account(mut)]
    pub trader: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub backstop: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.mint)]
    pub caller_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Backstop<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = backstop)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut, has_one = feed, has_one = book)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut, constraint = trader.key() != backstop.key() @ PerpsError::BadParams)]
    pub trader: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub backstop: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct Adl<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = backstop)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut, has_one = feed, has_one = book)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub loser: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub winner: Box<Account<'info, Trader>>,
    pub backstop: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct Funding<'info> {
    #[account(mut, has_one = feed, has_one = book)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SplineOwner<'info> {
    pub authority: Signer<'info>,
    #[account(has_one = book, has_one = splines)]
    pub market: Box<Account<'info, PerpMarket>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub splines: AccountLoader<'info, Splines>,
    #[account(mut, has_one = authority)]
    pub trader: Box<Account<'info, Trader>>,
}

#[derive(Accounts)]
pub struct SettleMarket<'info> {
    #[account(mut, has_one = feed, has_one = book, has_one = splines)]
    pub market: Box<Account<'info, PerpMarket>>,
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub splines: AccountLoader<'info, Splines>,
}

#[derive(Accounts)]
pub struct SettlePosition<'info> {
    #[account(seeds = [b"config"], bump = config.bump, has_one = backstop)]
    pub config: Box<Account<'info, PerpsConfig>>,
    #[account(mut)]
    pub market: Box<Account<'info, PerpMarket>>,
    #[account(mut)]
    pub trader: Box<Account<'info, Trader>>,
    #[account(mut)]
    pub backstop: Box<Account<'info, Trader>>,
}

// =============================================================================================
// Events and errors

#[event]
pub struct MarketAdded {
    pub market: Pubkey,
    pub feed: Pubkey,
}
#[event]
pub struct CollateralMoved {
    pub trader: Pubkey,
    pub amount: i64,
    /// 0 deposit, 1 withdraw, 2 fund isolated, 3 sweep.
    pub kind: u8,
}
#[event]
pub struct CoveredSet {
    pub trader: Pubkey,
    pub covered: bool,
}
#[event]
pub struct PerpFill {
    pub market: Pubkey,
    pub taker: Pubkey,
    pub maker: Pubkey,
    pub price_ticks: u32,
    pub lots: u64,
    pub taker_buy: bool,
    pub external: bool,
}
#[event]
pub struct OrderRested {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub order_id: u64,
    pub buy: bool,
    pub price_ticks: u32,
    pub lots: u64,
}
#[event]
pub struct OrderCancelled {
    pub market: Pubkey,
    pub order_id: u64,
    pub lots: u64,
}
#[event]
pub struct ConditionalPlaced {
    pub trader: Pubkey,
    pub id: u32,
    pub trigger: u8,
}
#[event]
pub struct TriggerArmed {
    pub trader: Pubkey,
    pub id: u32,
    /// Micro-USDC, paid to the spline owner.
    pub premium: u64,
    pub until: i64,
}
#[event]
pub struct ConditionalMissed {
    pub trader: Pubkey,
    pub id: u32,
}
#[event]
pub struct ConditionalDone {
    pub trader: Pubkey,
    pub id: u32,
    pub fired: bool,
}
#[event]
pub struct SplineUpdated {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub mid_ticks: u32,
}
#[event]
pub struct FundingPaid {
    pub feed: Pubkey,
    pub hourly_rate_ppm: i64,
    pub cum_funding: i128,
}
#[event]
pub struct Liquidated {
    pub trader: Pubkey,
    pub market: Pubkey,
    pub lots: u64,
    pub fee: u64,
    /// 3 through the book, 4 backstop.
    pub step: u8,
}
#[event]
pub struct Deleveraged {
    pub loser: Pubkey,
    pub winner: Pubkey,
    pub market: Pubkey,
    pub lots: u64,
    pub price_ppm: u32,
}
#[event]
pub struct MarketSettled {
    pub market: Pubkey,
    pub final_ppm: u32,
}
#[event]
pub struct PositionSettled {
    pub trader: Pubkey,
    pub market: Pubkey,
    pub lots: i64,
    pub final_ppm: u32,
    pub pnl: i64,
}

#[error_code]
pub enum PerpsError {
    #[msg("Bad parameters")]
    BadParams,
    #[msg("Paused")]
    Paused,
    #[msg("Not allowed for this signer")]
    Unauthorized,
    #[msg("Market is not open for this")]
    MarketClosed,
    #[msg("The Feed is halted: only cancels and reduce-only orders, no liquidations")]
    Halted,
    #[msg("Price must be 1 to 999 ticks")]
    BadPrice,
    #[msg("Limit price outside the band around the index")]
    OutsideBand,
    #[msg("Book account is not valid")]
    BadBook,
    #[msg("Book is full")]
    BookFull,
    #[msg("At most 64 resting orders per side per trader")]
    TooManyOrders,
    #[msg("Post-only order would cross")]
    PostOnlyWouldCross,
    #[msg("Fill-or-kill could not fill its minimum")]
    FillOrKillNotFilled,
    #[msg("Order would trade with itself")]
    SelfTrade,
    #[msg("A maker's trader account is missing")]
    MissingMaker,
    #[msg("Reduce-only order would not reduce")]
    ReduceOnly,
    #[msg("Not enough margin")]
    InsufficientMargin,
    #[msg("Not enough collateral")]
    InsufficientCollateral,
    #[msg("At most 8 positions per account")]
    TooManyPositions,
    #[msg("An isolated account holds one market")]
    IsolatedOneMarket,
    #[msg("At most 8 conditional orders per account")]
    TooManyConditionals,
    #[msg("Conditional order not found")]
    ConditionalNotFound,
    #[msg("Condition not met")]
    NotTriggered,
    #[msg("Accounts with a spline can't place book orders")]
    SplineAccount,
    #[msg("At most 8 splines per market")]
    TooManySplines,
    #[msg("Spline not found")]
    SplineNotFound,
    #[msg("Account is not at a tier that allows this")]
    NotLiquidatable,
    #[msg("Covered accounts are never liquidated")]
    Covered,
    #[msg("No position in this market")]
    NoPosition,
    #[msg("Nothing filled")]
    NoLiquidity,
    #[msg("Liquidation step must improve the account's health")]
    LiquidationDidNotHelp,
    #[msg("Isolated account still holds a position")]
    StillOpen,
    #[msg("The Feed is not Final")]
    NotFinal,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Orders that can take go through the relay while the game is live")]
    NotRelayed,
    #[msg("The Feed hasn't been published for a minute: nothing new opens until it is")]
    StaleFeed,
    #[msg("Play triggers can't be armed while the market is halted")]
    HaltedArm,
    #[msg("The house isn't arming play triggers on this market right now")]
    NoTriggerQuote,
}
