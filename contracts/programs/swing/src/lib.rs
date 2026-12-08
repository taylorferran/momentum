//! Swing: 5-minute "win chance Up or Down" markets, run the way Polymarket's 5- and 15-minute
//! crypto Up/Down markets are (docs/contracts.md §5).
//!
//! One market per window. Up and Down are SPL tokens minted by the market PDA; 1 Up + 1 Down is
//! always backed by $1 in the vault. One book per market, priced as the Up price in cents; a Down
//! order is the same book seen the other way round. A fill settles as a normal match, a mint or a
//! merge. The taker is settled in the same instruction; makers are credited to their
//! `SwingBalance` (passed as remaining accounts) and `claim` it later.
//!
//! A trader can also trade from a Perps trading account (`place_order_acct`): the order is paid
//! from that account by CPI, the shares are held for them here, and `settle` pays the account
//! once the window is decided. One deposit then covers Swing and Perps.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};
use book::{Book, BookError, MatchEnv, NewOrder, Order, OrderKind as BookKind, SelfTrade as BookSelfTrade, Side};
use feed::Feed;

declare_id!("H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT");

/// Token base units per share (6 decimals).
pub const UNIT: u64 = 1_000_000;
/// Micro-USDC per cent per share.
pub const CENT: u64 = 10_000;
/// Recommended book size: 64 orders a side fits the account in 10 KB.
pub const BOOK_CAPACITY: usize = 64;
pub const BOOK_LEN: usize = book::account_len(BOOK_CAPACITY);
/// A window's price must come from a Live sample at most this long after its start or end.
pub const SAMPLE_WINDOW_S: i64 = 60;
/// After this long past the end, an undecided market can always resolve 50/50.
pub const INVALID_GRACE_S: i64 = 3_600;

pub const KIND_PRICE: u8 = 0;
/// A decided window can be closed (its rent back to the keeper) once this little is left in the vault.
pub const CLOSE_DUST: u64 = 10_000;
/// The app's fee payer (Kora, behind `/api/relay`). An order that can take liquidity needs its
/// signature, so it passes through the relay, which holds it for a moment while the game is live
/// (a speed bump, the way Betfair delays in-play bets): nobody trades the house's quotes faster
/// than the house can requote them. Resting post-only orders don't need it.
#[cfg(not(feature = "test-relayer"))]
pub const RELAYER: Pubkey = anchor_lang::solana_program::pubkey!("4BaPFEgJ6iL6cu5UvAYa9Cg89ySZXGF7QAT29vCGbu9G");
#[cfg(feature = "test-relayer")]
pub const RELAYER: Pubkey = anchor_lang::solana_program::pubkey!("GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB");

pub const STATUS_TRADING: u8 = 0;
pub const STATUS_UP: u8 = 1;
pub const STATUS_DOWN: u8 = 2;
pub const STATUS_HALF: u8 = 3;

/// A price window ending within this of its price to beat is a tie: every share pays 50¢.
/// 500 ppm is 0.05 on the screen's 0 to 100 scale, so a tie is what shows there as no change.
pub const TIE_PPM: u32 = 500;
/// The 0 to 100 line in ppm.
pub const PPM: u32 = 1_000_000;
/// The clock's drift added to a price to beat is at most this (5 on the 0 to 100 line). A side
/// leading by one with 10 minutes left gains about 3 in five quiet minutes.
pub const MAX_DRIFT_PPM: u32 = 50_000;
/// The price to beat must be recorded this soon after the start, or the window resolves 50/50.
pub const RECORD_GRACE_S: i64 = 90;

/// What a resting order is, stored in the book's tag.
pub const TAG_BUY_UP: u32 = 0;
pub const TAG_SELL_UP: u32 = 1;
pub const TAG_BUY_DOWN: u32 = 2;
pub const TAG_SELL_DOWN: u32 = 3;

#[program]
pub mod swing {
    use super::*;

    pub fn init_config(
        ctx: Context<InitConfig>,
        keeper: Pubkey,
        resolver: Pubkey,
        fee_rate_bps: u16,
        window_s: u32,
    ) -> Result<()> {
        require!(window_s > 0 && fee_rate_bps <= 10_000, SwingError::BadParams);
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.keeper = keeper;
        c.resolver = resolver;
        c.mint = ctx.accounts.mint.key();
        c.treasury = ctx.accounts.treasury.key();
        c.feed_program = feed::ID;
        c.fee_rate_bps = fee_rate_bps;
        c.window_s = window_s;
        c.paused = false;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_config(
        ctx: Context<AdminConfig>,
        keeper: Pubkey,
        resolver: Pubkey,
        fee_rate_bps: u16,
        paused: bool,
    ) -> Result<()> {
        require!(fee_rate_bps <= 10_000, SwingError::BadParams);
        let c = &mut ctx.accounts.config;
        c.keeper = keeper;
        c.resolver = resolver;
        c.fee_rate_bps = fee_rate_bps;
        c.paused = paused;
        Ok(())
    }

    /// Keeper: a price window on a Feed. The book account must already exist, owned by this
    /// program, zeroed and rent exempt (the keeper creates it in the same transaction).
    pub fn create_market(ctx: Context<CreateMarket>, start_ts: i64) -> Result<()> {
        let c = &ctx.accounts.config;
        require!(!c.paused, SwingError::Paused);
        require!(ctx.accounts.feed.is_live(), SwingError::FeedNotLive);
        let now = Clock::get()?.unix_timestamp;
        require!(start_ts % c.window_s as i64 == 0 && start_ts > now, SwingError::BadWindow);
        let key = ctx.accounts.market.key();
        init_book(&ctx.accounts.book, key)?;
        let m = &mut ctx.accounts.market;
        m.kind = KIND_PRICE;
        m.feed = ctx.accounts.feed.key();
        m.start_ts = start_ts;
        m.end_ts = start_ts + c.window_s as i64;
        m.bump = ctx.bumps.market;
        m.up_mint = ctx.accounts.up_mint.key();
        m.down_mint = ctx.accounts.down_mint.key();
        m.book = ctx.accounts.book.key();
        m.status = STATUS_TRADING;
        emit!(MarketCreated { market: key, kind: KIND_PRICE, feed: m.feed, start_ts, end_ts: m.end_ts });
        Ok(())
    }

    /// Keeper, in the same transaction as `create_market`: the vault and
    /// the two escrows (split out to keep each instruction inside the stack limit).
    pub fn create_market_vaults(ctx: Context<CreateMarketVaults>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.vault == Pubkey::default(), SwingError::BadParams);
        m.vault = ctx.accounts.vault.key();
        m.up_escrow = ctx.accounts.up_escrow.key();
        m.down_escrow = ctx.accounts.down_escrow.key();
        Ok(())
    }

    /// 1 gUSDC in, 1 Up and 1 Down out (in base units).
    pub fn split(ctx: Context<SplitMerge>, amount: u64) -> Result<()> {
        let m = &ctx.accounts.market;
        require!(!ctx.accounts.config.paused, SwingError::Paused);
        require!(m.status == STATUS_TRADING, SwingError::NotTrading);
        let a = &ctx.accounts;
        transfer_user(&a.token_program, &a.user_usdc, &a.vault, &a.user, amount)?;
        mint_market(&a.token_program, m, &a.up_mint, &a.user_up, amount)?;
        mint_market(&a.token_program, m, &a.down_mint, &a.user_down, amount)?;
        emit!(SplitMerged { market: m.key(), user: a.user.key(), amount, split: true });
        Ok(())
    }

    /// 1 Up and 1 Down in, 1 gUSDC out. Allowed at any time: a pair is always worth $1.
    pub fn merge(ctx: Context<SplitMerge>, amount: u64) -> Result<()> {
        let a = &ctx.accounts;
        let m = &a.market;
        burn_user(&a.token_program, &a.up_mint, &a.user_up, &a.user, amount)?;
        burn_user(&a.token_program, &a.down_mint, &a.user_down, &a.user, amount)?;
        transfer_market(&a.token_program, m, &a.vault, &a.user_usdc, amount)?;
        emit!(SplitMerged { market: m.key(), user: a.user.key(), amount, split: false });
        Ok(())
    }

    /// Buy or sell Up or Down. Makers hit by this order must have their `SwingBalance` in the
    /// remaining accounts; matching stops at the first maker that isn't there.
    pub fn place_order<'info>(ctx: Context<'_, '_, 'info, 'info, PlaceOrder<'info>>, args: PlaceOrderArgs) -> Result<()> {
        require!(args.kind == OrderType::PostOnly || relayed(ctx.remaining_accounts), SwingError::NotRelayed);
        let now = Clock::get()?;
        let a = &ctx.accounts;
        let o = prepare(&a.config, &a.market, &args, now.unix_timestamp)?;
        let user = a.user.key();

        // Escrow the whole order up front.
        match o.tag {
            TAG_BUY_UP | TAG_BUY_DOWN => transfer_user(&a.token_program, &a.user_usdc, &a.vault, &a.user, o.esc.usdc)?,
            TAG_SELL_UP => transfer_user(&a.token_program, &a.user_up, &a.up_escrow, &a.user, o.esc.up)?,
            _ => transfer_user(&a.token_program, &a.user_down, &a.down_escrow, &a.user, o.esc.down)?,
        }

        let mut makers = load_makers(ctx.remaining_accounts, a.market.key())?;
        let x = match_order(&a.book, &a.market, a.config.fee_rate_bps, user, &o, &args, &makers, now.slot)?;
        apply_credits(&x.credits, user, &mut ctx.accounts.balance, &mut makers)?;

        let a = &ctx.accounts;
        let m = &a.market;
        let tp = &a.token_program;
        let t = &x.t;
        settle_pairs(tp, m, &a.up_mint, &a.down_mint, &a.up_escrow, &a.down_escrow, t)?;
        if t.mint_up > 0 {
            mint_market(tp, m, &a.up_mint, &a.user_up, t.mint_up)?;
        }
        if t.mint_down > 0 {
            mint_market(tp, m, &a.down_mint, &a.user_down, t.mint_down)?;
        }
        if t.up_out > 0 {
            transfer_market(tp, m, &a.up_escrow, &a.user_up, t.up_out)?;
        }
        if t.down_out > 0 {
            transfer_market(tp, m, &a.down_escrow, &a.user_down, t.down_out)?;
        }
        if t.usdc_out > 0 {
            transfer_market(tp, m, &a.vault, &a.user_usdc, t.usdc_out)?;
        }
        if t.fee > 0 {
            transfer_user(tp, &a.user_usdc, &a.treasury, &a.user, t.fee)?;
        }

        let market_key = m.key();
        let b = &mut ctx.accounts.balance;
        b.owner = user;
        b.market = market_key;
        b.bump = ctx.bumps.balance;
        emit_placed(market_key, user, &o, &x);
        Ok(())
    }

    /// Trade from a Perps trading account instead of the wallet: deposit once, trade Swing and
    /// Perps from the same money. The account's owner or its trading key (the one-tap session key)
    /// signs; `payer` funds the balance account's rent, so a fee payer such as Kora can cover it.
    /// A buy is paid from the account (Perps' `swing_pay`); shares stay in this market's escrows,
    /// recorded in the owner's `SwingBalance`; a sale's proceeds go straight back to the account,
    /// and `settle` pays what is left once the window is decided. Takes liquidity only: nothing rests.
    pub fn place_order_acct<'info>(ctx: Context<'_, '_, 'info, 'info, PlaceOrderAcct<'info>>, args: PlaceOrderArgs) -> Result<()> {
        require!(
            matches!(args.kind, OrderType::ImmediateOrCancel | OrderType::FillOrKill | OrderType::Market),
            SwingError::TakeOnly
        );
        require!(relayed(ctx.remaining_accounts), SwingError::NotRelayed);
        let now = Clock::get()?;
        let a = &ctx.accounts;
        let o = prepare(&a.config, &a.market, &args, now.unix_timestamp)?;
        let user = a.trader.authority;

        // Escrow: a buy is paid from the trading account; a sale spends shares already held here.
        if o.esc.usdc > 0 {
            pay_from_account(a, o.esc.usdc)?;
        }
        {
            let b = &mut ctx.accounts.balance;
            b.up = b.up.checked_sub(o.esc.up).ok_or(SwingError::NotEnoughShares)?;
            b.down = b.down.checked_sub(o.esc.down).ok_or(SwingError::NotEnoughShares)?;
        }

        let a = &ctx.accounts;
        let mut makers = load_makers(ctx.remaining_accounts, a.market.key())?;
        let x = match_order(&a.book, &a.market, a.config.fee_rate_bps, user, &o, &args, &makers, now.slot)?;
        apply_credits(&x.credits, user, &mut ctx.accounts.balance, &mut makers)?;

        let a = &ctx.accounts;
        let m = &a.market;
        let tp = &a.token_program;
        let t = &x.t;
        settle_pairs(tp, m, &a.up_mint, &a.down_mint, &a.up_escrow, &a.down_escrow, t)?;
        // Shares bought stay in the escrows (minted there, or simply left there), held for the owner.
        if t.mint_up > 0 {
            mint_market(tp, m, &a.up_mint, &a.up_escrow, t.mint_up)?;
        }
        if t.mint_down > 0 {
            mint_market(tp, m, &a.down_mint, &a.down_escrow, t.mint_down)?;
        }
        // Money: what came back less the fee goes to the account; a fee bigger than that comes from it.
        if t.usdc_out > t.fee {
            credit_account(tp, m, &a.vault, &a.trader.to_account_info(), &a.perps_config, &a.perps_vault, &a.perps_program, t.usdc_out - t.fee)?;
        } else if t.fee > t.usdc_out {
            pay_from_account(a, t.fee - t.usdc_out)?;
        }
        if t.fee > 0 {
            transfer_market(tp, m, &a.vault, &a.treasury, t.fee)?;
        }

        let market_key = m.key();
        let b = &mut ctx.accounts.balance;
        b.up = b.up.checked_add(t.mint_up + t.up_out).ok_or(SwingError::Overflow)?;
        b.down = b.down.checked_add(t.mint_down + t.down_out).ok_or(SwingError::Overflow)?;
        b.owner = user;
        b.market = market_key;
        b.bump = ctx.bumps.balance;
        emit_placed(market_key, user, &o, &x);
        Ok(())
    }

    /// Anyone, once a window is decided: pay what a wallet holds in it into that wallet's Perps
    /// trading account (portfolio 0, the cross account). Shares are burned from the escrows at $1,
    /// $0 or 50c, plus any money credited to the balance. The keeper runs this for every holder,
    /// so winnings arrive on their own.
    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        let a = &ctx.accounts;
        let m = &a.market;
        let (up_num, down_num) = match m.status {
            STATUS_UP => (2u128, 0u128),
            STATUS_DOWN => (0, 2),
            STATUS_HALF => (1, 1),
            _ => return err!(SwingError::NotResolved),
        };
        let (usdc, up, down) = (a.balance.usdc, a.balance.up, a.balance.down);
        let tp = &a.token_program;
        if up > 0 {
            burn_market(tp, m, &a.up_mint, &a.up_escrow, up)?;
        }
        if down > 0 {
            burn_market(tp, m, &a.down_mint, &a.down_escrow, down)?;
        }
        let won = u64::try_from((up as u128 * up_num + down as u128 * down_num) / 2).map_err(|_| SwingError::Overflow)?;
        let pay = usdc.checked_add(won).ok_or(SwingError::Overflow)?;
        if pay > 0 {
            credit_account(tp, m, &a.vault, &a.trader.to_account_info(), &a.perps_config, &a.perps_vault, &a.perps_program, pay)?;
        }
        let market_key = m.key();
        let b = &mut ctx.accounts.balance;
        b.usdc = 0;
        b.up = 0;
        b.down = 0;
        emit!(Settled { market: market_key, user: b.owner, up, down, paid: pay });
        Ok(())
    }

    pub fn cancel_order(ctx: Context<Cancel>, order_id: u64) -> Result<()> {
        let removed = {
            let mut data = ctx.accounts.book.try_borrow_mut_data()?;
            let mut bk = Book::load(&mut data).map_err(book_err)?;
            bk.cancel(&ctx.accounts.user.key().to_bytes(), order_id).ok_or(SwingError::OrderNotFound)?
        };
        refund(&ctx.accounts, &[removed.order])
    }

    pub fn cancel_all(ctx: Context<Cancel>) -> Result<()> {
        let removed: Vec<Order> = {
            let mut data = ctx.accounts.book.try_borrow_mut_data()?;
            let mut bk = Book::load(&mut data).map_err(book_err)?;
            bk.cancel_all(&ctx.accounts.user.key().to_bytes()).into_iter().map(|r| r.order).collect()
        };
        refund(&ctx.accounts, &removed)
    }

    /// Pay out what fills credited to this wallet as a maker.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let a = &ctx.accounts;
        let m = &a.market;
        let (usdc, up, down) = (a.balance.usdc, a.balance.up, a.balance.down);
        if usdc > 0 {
            transfer_market(&a.token_program, m, &a.vault, &a.user_usdc, usdc)?;
        }
        if up > 0 {
            transfer_market(&a.token_program, m, &a.up_escrow, &a.user_up, up)?;
        }
        if down > 0 {
            transfer_market(&a.token_program, m, &a.down_escrow, &a.user_down, down)?;
        }
        let market_key = m.key();
        let b = &mut ctx.accounts.balance;
        b.usdc = 0;
        b.up = 0;
        b.down = 0;
        emit!(Claimed { market: market_key, user: b.owner, usdc, up, down });
        Ok(())
    }

    /// Keeper or oracle, after the start: the price to beat is the TWAP of the first Live sample
    /// at or after the start (within 60 s), plus the clock's drift: how far the line moves in a
    /// window where nothing happens (a leading side's chance rises as time runs out). With the
    /// drift in, Up means the line beat the clock, and a window is close to 50/50 whatever the
    /// score. The oracle works the drift out from the score and the clock (docs/contracts.md §5);
    /// it is capped at `MAX_DRIFT_PPM` and must be recorded within `RECORD_GRACE_S` of the start.
    pub fn record_beat(ctx: Context<RecordBeat>, drift_ppm: i32) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.config;
        let by = ctx.accounts.recorder.key();
        require!(by == c.keeper || by == c.resolver, SwingError::NotRecorder);
        require!(drift_ppm.unsigned_abs() <= MAX_DRIFT_PPM, SwingError::BadParams);
        let m = &mut ctx.accounts.market;
        require!(m.kind == KIND_PRICE && m.status == STATUS_TRADING, SwingError::NotTrading);
        require!(m.beat_ts == 0, SwingError::AlreadyRecorded);
        require!(now >= m.start_ts, SwingError::TooEarly);
        require!(now <= m.start_ts + RECORD_GRACE_S, SwingError::RecordTooLate);
        let s = ctx.accounts.feed.first_live_between(m.start_ts, SAMPLE_WINDOW_S).ok_or(SwingError::NoSample)?;
        let beat = (s.twap_ppm as i64 + drift_ppm as i64).clamp(0, PPM as i64) as u32;
        m.beat_ppm = beat;
        m.beat_ts = s.publish_ts;
        m.drift_ppm = drift_ppm;
        emit!(BeatRecorded { market: m.key(), beat_ppm: beat, start_ppm: s.twap_ppm, drift_ppm, ts: s.publish_ts });
        Ok(())
    }

    /// Anyone, after the end: Up if the final TWAP is above the price to beat, Down if below,
    /// and 50/50 if within `TIE_PPM` of it (a tie refunds both sides at 50¢ a share).
    /// If the Feed went Final instead, its final price decides.
    pub fn resolve(ctx: Context<Record>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let f = &ctx.accounts.feed;
        let m = &mut ctx.accounts.market;
        require!(m.kind == KIND_PRICE && m.status == STATUS_TRADING, SwingError::NotTrading);
        require!(now >= m.end_ts, SwingError::TooEarly);
        require!(m.beat_ts != 0, SwingError::NoBeat);
        let (final_ppm, ts) = match f.first_live_between(m.end_ts, SAMPLE_WINDOW_S) {
            Some(s) => (s.twap_ppm, s.publish_ts),
            None if f.is_final() => (f.final_ppm, f.publish_ts),
            None => return err!(SwingError::NoSample),
        };
        m.final_ppm = final_ppm;
        m.final_ts = ts;
        m.status = if final_ppm.abs_diff(m.beat_ppm) < TIE_PPM {
            STATUS_HALF
        } else if final_ppm > m.beat_ppm {
            STATUS_UP
        } else {
            STATUS_DOWN
        };
        emit!(Resolved { market: m.key(), status: m.status, beat_ppm: m.beat_ppm, final_ppm });
        Ok(())
    }

    /// Anyone: 50/50 when no Live price exists within 60 s of the start or the end (or, as a
    /// backstop, an hour after the end with nothing decided).
    pub fn resolve_invalid(ctx: Context<Record>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let f = &ctx.accounts.feed;
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_TRADING, SwingError::NotTrading);
        let late = now > m.end_ts + INVALID_GRACE_S;
        let missing = |target: i64| {
            now > target + SAMPLE_WINDOW_S && f.covers(target) && f.first_live_between(target, SAMPLE_WINDOW_S).is_none()
        };
        // No price to beat: no Live sample near the start, or none recorded in time.
        let no_beat = m.beat_ts == 0 && (missing(m.start_ts) || now > m.start_ts + RECORD_GRACE_S);
        let price_gap = m.kind == KIND_PRICE && (no_beat || (now >= m.end_ts && !f.is_final() && missing(m.end_ts)));
        require!(late || price_gap, SwingError::NotInvalid);
        m.status = STATUS_HALF;
        emit!(Resolved { market: m.key(), status: STATUS_HALF, beat_ppm: m.beat_ppm, final_ppm: 0 });
        Ok(())
    }

    /// Keeper, once a decided window has paid everyone out (no shares left, no resting orders and
    /// at most `CLOSE_DUST` in the vault): sweep the dust to the treasury and close the book, the
    /// vault, the escrows and the market, their rent back to the keeper. The two share mints stay
    /// (SPL mints can't be closed).
    pub fn close_window(ctx: Context<CloseWindow>) -> Result<()> {
        let a = &ctx.accounts;
        let m = &a.market;
        require!(matches!(m.status, STATUS_UP | STATUS_DOWN | STATUS_HALF), SwingError::NotResolved);
        require!(a.up_mint.supply == 0 && a.down_mint.supply == 0, SwingError::StillHeld);
        require!(a.up_escrow.amount == 0 && a.down_escrow.amount == 0 && a.vault.amount <= CLOSE_DUST, SwingError::StillHeld);
        {
            let mut data = a.book.try_borrow_mut_data()?;
            let bk = Book::load(&mut data).map_err(book_err)?;
            require!(bk.best(Side::Bid).is_none() && bk.best(Side::Ask).is_none(), SwingError::StillHeld);
        }
        let tp = &a.token_program;
        if a.vault.amount > 0 {
            transfer_market(tp, m, &a.vault, &a.treasury, a.vault.amount)?;
        }
        for acct in [&a.vault, &a.up_escrow, &a.down_escrow] {
            with_market_seeds(m, |seeds| {
                token::close_account(CpiContext::new_with_signer(
                    tp.to_account_info(),
                    token::CloseAccount { account: acct.to_account_info(), destination: a.keeper.to_account_info(), authority: m.to_account_info() },
                    &[seeds],
                ))
            })?;
        }
        let book = a.book.to_account_info();
        let keeper = a.keeper.to_account_info();
        **keeper.try_borrow_mut_lamports()? += book.lamports();
        **book.try_borrow_mut_lamports()? = 0;
        book.realloc(0, false)?;
        book.assign(&anchor_lang::solana_program::system_program::ID);
        emit!(WindowClosed { market: m.key() });
        Ok(())
    }

    /// Burn resolved tokens for $1, $0 or 50c each.
    pub fn redeem(ctx: Context<SplitMerge>, up_amount: u64, down_amount: u64) -> Result<()> {
        let a = &ctx.accounts;
        let m = &a.market;
        let (up_num, down_num) = match m.status {
            STATUS_UP => (2, 0),
            STATUS_DOWN => (0, 2),
            STATUS_HALF => (1, 1),
            _ => return err!(SwingError::NotResolved),
        };
        if up_amount > 0 {
            burn_user(&a.token_program, &a.up_mint, &a.user_up, &a.user, up_amount)?;
        }
        if down_amount > 0 {
            burn_user(&a.token_program, &a.down_mint, &a.user_down, &a.user, down_amount)?;
        }
        let pay = (up_amount as u128 * up_num + down_amount as u128 * down_num) / 2;
        let pay = u64::try_from(pay).map_err(|_| SwingError::Overflow)?;
        if pay > 0 {
            transfer_market(&a.token_program, m, &a.vault, &a.user_usdc, pay)?;
        }
        emit!(Redeemed { market: m.key(), user: a.user.key(), up_amount, down_amount, paid: pay });
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// Helpers

struct Env<'a> {
    user: [u8; 32],
    owners: &'a [[u8; 32]],
}

impl MatchEnv for Env<'_> {
    fn can_touch(&mut self, o: &Order) -> bool {
        o.owner == self.user || self.owners.contains(&o.owner)
    }
}

#[derive(Default, Clone, Copy)]
pub struct Escrow {
    pub usdc: u64,
    pub up: u64,
    pub down: u64,
}

impl Escrow {
    fn usdc(v: u64) -> Self {
        Escrow { usdc: v, ..Default::default() }
    }
    fn up(v: u64) -> Self {
        Escrow { up: v, ..Default::default() }
    }
    fn down(v: u64) -> Self {
        Escrow { down: v, ..Default::default() }
    }
    fn add(&mut self, e: Escrow) {
        self.usdc += e.usdc;
        self.up += e.up;
        self.down += e.down;
    }
}

/// What a resting order of `lots` at book price `price` holds in escrow.
pub fn escrow_of(tag: u32, price: u32, lots: u64) -> Result<Escrow> {
    let p = price as u64;
    Ok(match tag {
        TAG_BUY_UP => Escrow::usdc(lots.checked_mul(p * CENT).ok_or(SwingError::Overflow)?),
        TAG_BUY_DOWN => Escrow::usdc(lots.checked_mul((100 - p) * CENT).ok_or(SwingError::Overflow)?),
        TAG_SELL_UP => Escrow::up(lots.checked_mul(UNIT).ok_or(SwingError::Overflow)?),
        TAG_SELL_DOWN => Escrow::down(lots.checked_mul(UNIT).ok_or(SwingError::Overflow)?),
        _ => return err!(SwingError::BadParams),
    })
}

/// Polymarket's taker fee: `shares * rate * p * (1 - p)`, in micro-USDC, rounded up.
pub fn taker_fee(shares: u64, price_cents: u64, fee_rate_bps: u16) -> u64 {
    let num = shares as u128 * fee_rate_bps as u128 * price_cents as u128 * (100 - price_cents) as u128;
    num.div_ceil(100) as u64
}

/// An incoming order, checked and priced on the book.
struct Prepared {
    side: Side,
    book_price: u32,
    tag: u32,
    lots: u64,
    /// What the whole order escrows up front.
    esc: Escrow,
}

fn prepare(cfg: &SwingConfig, m: &SwingMarket, args: &PlaceOrderArgs, now: i64) -> Result<Prepared> {
    require!(!cfg.paused, SwingError::Paused);
    require!(m.status == STATUS_TRADING && now < m.end_ts, SwingError::NotTrading);
    require!(args.shares > 0, SwingError::BadParams);
    let token_price = if args.kind == OrderType::Market {
        if args.action == Action::Buy { 99 } else { 1 }
    } else {
        args.price
    };
    require!((1..=99).contains(&token_price), SwingError::BadPrice);
    let (side, book_price, tag) = match (args.action, args.outcome) {
        (Action::Buy, Outcome::Up) => (Side::Bid, token_price as u32, TAG_BUY_UP),
        (Action::Sell, Outcome::Up) => (Side::Ask, token_price as u32, TAG_SELL_UP),
        (Action::Buy, Outcome::Down) => (Side::Ask, 100 - token_price as u32, TAG_BUY_DOWN),
        (Action::Sell, Outcome::Down) => (Side::Bid, 100 - token_price as u32, TAG_SELL_DOWN),
    };
    let esc = escrow_of(tag, book_price, args.shares)?;
    Ok(Prepared { side, book_price, tag, lots: args.shares, esc })
}

/// The relay co-signed this transaction (see `RELAYER`).
fn relayed(ras: &[AccountInfo]) -> bool {
    ras.iter().any(|a| a.key == &RELAYER && a.is_signer)
}

/// The makers' balance accounts, passed as remaining accounts.
fn load_makers<'info>(ras: &'info [AccountInfo<'info>], market: Pubkey) -> Result<Vec<Account<'info, SwingBalance>>> {
    let mut makers: Vec<Account<'info, SwingBalance>> = Vec::with_capacity(ras.len());
    for ai in ras.iter().filter(|ai| ai.key != &RELAYER) {
        let b: Account<'info, SwingBalance> = Account::try_from(ai)?;
        require_keys_eq!(b.market, market, SwingError::WrongMarket);
        makers.push(b);
    }
    Ok(makers)
}

struct Matched {
    t: TakerFlows,
    credits: Vec<([u8; 32], Escrow)>,
    filled: u64,
    posted: Option<Order>,
}

/// Match the order on the book and work out what moves: the taker's flows and each maker's credit.
#[allow(clippy::too_many_arguments)]
fn match_order(
    book: &UncheckedAccount,
    m: &Account<SwingMarket>,
    fee_rate_bps: u16,
    user: Pubkey,
    o: &Prepared,
    args: &PlaceOrderArgs,
    makers: &[Account<SwingBalance>],
    slot: u64,
) -> Result<Matched> {
    let owners: Vec<[u8; 32]> = makers.iter().map(|b| b.owner.to_bytes()).collect();
    let order = NewOrder {
        owner: user.to_bytes(),
        side: o.side,
        kind: args.kind.into(),
        price: o.book_price,
        lots: o.lots,
        min_fill_lots: args.min_fill_shares,
        last_valid_slot: args.last_valid_slot,
        match_limit: args.match_limit,
        self_trade: args.self_trade.into(),
        tag: o.tag,
    };
    let result = {
        let mut data = book.try_borrow_mut_data()?;
        let mut bk = Book::load(&mut data).map_err(book_err)?;
        require!(bk.market() == m.key().to_bytes(), SwingError::WrongMarket);
        let mut env = Env { user: user.to_bytes(), owners: &owners };
        bk.place(&order, slot, (1, 99), &mut env).map_err(book_err)?
    };

    let tag = o.tag;
    let mut t = TakerFlows::default();
    let mut credits: Vec<([u8; 32], Escrow)> = Vec::new();
    let mut credit = |owner: [u8; 32], e: Escrow| match credits.iter_mut().find(|(o, _)| *o == owner) {
        Some((_, c)) => c.add(e),
        None => credits.push((owner, e)),
    };
    let taker_is_bid = o.side == Side::Bid;
    for f in &result.fills {
        let p = f.price as u64;
        let n = f.lots;
        let (bid_tag, ask_tag) = if taker_is_bid { (tag, f.maker_tag) } else { (f.maker_tag, tag) };
        let shares = n * UNIT;
        let usdc = |c: u64| c * n * CENT;
        match (bid_tag, ask_tag) {
            (TAG_BUY_UP, TAG_SELL_UP) => {
                if taker_is_bid {
                    t.up_out += shares;
                    credit(f.maker, Escrow::usdc(usdc(p)));
                } else {
                    t.usdc_out += usdc(p);
                    credit(f.maker, Escrow::up(shares));
                }
            }
            (TAG_BUY_UP, TAG_BUY_DOWN) => {
                if taker_is_bid {
                    t.mint_up += shares;
                    t.mint_down_escrow += shares;
                    credit(f.maker, Escrow::down(shares));
                } else {
                    t.mint_down += shares;
                    t.mint_up_escrow += shares;
                    credit(f.maker, Escrow::up(shares));
                }
            }
            (TAG_SELL_DOWN, TAG_SELL_UP) => {
                t.burn_pairs += shares;
                if taker_is_bid {
                    t.usdc_out += usdc(100 - p);
                    credit(f.maker, Escrow::usdc(usdc(p)));
                } else {
                    t.usdc_out += usdc(p);
                    credit(f.maker, Escrow::usdc(usdc(100 - p)));
                }
            }
            (TAG_SELL_DOWN, TAG_BUY_DOWN) => {
                if taker_is_bid {
                    t.usdc_out += usdc(100 - p);
                    credit(f.maker, Escrow::down(shares));
                } else {
                    t.down_out += shares;
                    credit(f.maker, Escrow::usdc(usdc(100 - p)));
                }
            }
            _ => return err!(SwingError::BadParams),
        }
        // Price improvement goes back to a buying taker.
        match tag {
            TAG_BUY_UP => t.usdc_out += usdc(o.book_price as u64 - p),
            TAG_BUY_DOWN => t.usdc_out += usdc(p - o.book_price as u64),
            _ => {}
        }
        t.fee += taker_fee(n, p, fee_rate_bps);
        emit!(Filled {
            market: m.key(),
            maker: Pubkey::new_from_array(f.maker),
            taker: user,
            maker_order_id: f.maker_order_id,
            maker_tag: f.maker_tag,
            taker_tag: tag,
            up_price_cents: f.price as u8,
            shares: n,
        });
    }
    // Expired or self-trade-cancelled resting orders go back to their owners' balances.
    for r in &result.removed {
        credit(r.order.owner, escrow_of(r.order.tag, r.order.price, r.order.lots)?);
    }
    // The incoming order's unfilled, unrested part comes straight back.
    let back = escrow_of(tag, o.book_price, result.cancelled_lots)?;
    t.usdc_out += back.usdc;
    t.up_out += back.up;
    t.down_out += back.down;
    Ok(Matched { t, credits, filled: result.filled_lots, posted: result.posted })
}

/// Credit makers (and the taker's own balance, for its own removed orders) and save the makers.
fn apply_credits(
    credits: &[([u8; 32], Escrow)],
    user: Pubkey,
    own: &mut Account<SwingBalance>,
    makers: &mut [Account<SwingBalance>],
) -> Result<()> {
    for (owner, e) in credits {
        if *owner == user.to_bytes() {
            own.credit(*e);
        } else {
            let b = makers.iter_mut().find(|b| b.owner.to_bytes() == *owner).ok_or(SwingError::MissingMaker)?;
            b.credit(*e);
        }
    }
    for b in makers.iter() {
        b.exit(&crate::ID)?;
    }
    Ok(())
}

/// Merged pairs are burned; shares minted for makers go to the escrows.
fn settle_pairs<'info>(
    tp: &Program<'info, Token>,
    m: &Account<'info, SwingMarket>,
    up_mint: &Account<'info, Mint>,
    down_mint: &Account<'info, Mint>,
    up_escrow: &Account<'info, TokenAccount>,
    down_escrow: &Account<'info, TokenAccount>,
    t: &TakerFlows,
) -> Result<()> {
    if t.burn_pairs > 0 {
        burn_market(tp, m, up_mint, up_escrow, t.burn_pairs)?;
        burn_market(tp, m, down_mint, down_escrow, t.burn_pairs)?;
    }
    if t.mint_up_escrow > 0 {
        mint_market(tp, m, up_mint, up_escrow, t.mint_up_escrow)?;
    }
    if t.mint_down_escrow > 0 {
        mint_market(tp, m, down_mint, down_escrow, t.mint_down_escrow)?;
    }
    Ok(())
}

fn emit_placed(market: Pubkey, user: Pubkey, o: &Prepared, x: &Matched) {
    emit!(OrderPlaced {
        market,
        user,
        order_id: x.posted.map(|p| p.order_id).unwrap_or(0),
        tag: o.tag,
        up_price_cents: o.book_price as u8,
        shares: o.lots,
        filled: x.filled,
        rested: x.posted.map(|p| p.lots).unwrap_or(0),
        fee: x.t.fee,
    });
}

/// Perps' `swing_pay`: money for this order from the trading account into the market's vault.
fn pay_from_account<'info>(a: &PlaceOrderAcct<'info>, amount: u64) -> Result<()> {
    with_market_seeds(&a.market, |seeds| {
        perps::cpi::swing_pay(
            CpiContext::new_with_signer(
                a.perps_program.to_account_info(),
                perps::cpi::accounts::SwingPay {
                    actor: a.actor.to_account_info(),
                    swing_market: a.market.to_account_info(),
                    config: a.perps_config.to_account_info(),
                    trader: a.trader.to_account_info(),
                    vault: a.perps_vault.to_account_info(),
                    dest: a.vault.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    })
}

/// Perps' `deposit_to`: money from the market's vault into a trading account.
#[allow(clippy::too_many_arguments)]
fn credit_account<'info>(
    tp: &Program<'info, Token>,
    m: &Account<'info, SwingMarket>,
    vault: &Account<'info, TokenAccount>,
    trader: &AccountInfo<'info>,
    perps_config: &UncheckedAccount<'info>,
    perps_vault: &UncheckedAccount<'info>,
    perps_program: &Program<'info, perps::program::Perps>,
    amount: u64,
) -> Result<()> {
    with_market_seeds(m, |seeds| {
        perps::cpi::deposit_to(
            CpiContext::new_with_signer(
                perps_program.to_account_info(),
                perps::cpi::accounts::DepositTo {
                    depositor: m.to_account_info(),
                    config: perps_config.to_account_info(),
                    trader: trader.clone(),
                    vault: perps_vault.to_account_info(),
                    source: vault.to_account_info(),
                    token_program: tp.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    })
}

#[derive(Default)]
struct TakerFlows {
    usdc_out: u64,
    up_out: u64,
    down_out: u64,
    mint_up: u64,
    mint_down: u64,
    mint_up_escrow: u64,
    mint_down_escrow: u64,
    burn_pairs: u64,
    fee: u64,
}

fn init_book(book: &UncheckedAccount, market: Pubkey) -> Result<()> {
    require_keys_eq!(*book.owner, crate::ID, SwingError::BadBook);
    require!(Rent::get()?.is_exempt(book.lamports(), book.data_len()), SwingError::BadBook);
    let mut data = book.try_borrow_mut_data()?;
    Book::init(&mut data, market.to_bytes()).map_err(book_err)?;
    Ok(())
}

fn refund<'info>(a: &Cancel<'info>, removed: &[Order]) -> Result<()> {
    let mut e = Escrow::default();
    for o in removed {
        e.add(escrow_of(o.tag, o.price, o.lots)?);
    }
    let m = &a.market;
    if e.usdc > 0 {
        transfer_market(&a.token_program, m, &a.vault, &a.user_usdc, e.usdc)?;
    }
    if e.up > 0 {
        transfer_market(&a.token_program, m, &a.up_escrow, &a.user_up, e.up)?;
    }
    if e.down > 0 {
        transfer_market(&a.token_program, m, &a.down_escrow, &a.user_down, e.down)?;
    }
    for o in removed {
        emit!(OrderCancelled { market: m.key(), user: a.user.key(), order_id: o.order_id, shares: o.lots });
    }
    Ok(())
}

fn with_market_seeds<R>(m: &SwingMarket, f: impl FnOnce(&[&[u8]]) -> R) -> R {
    let ts = m.start_ts.to_le_bytes();
    let bump = [m.bump];
    f(&[b"market", m.feed.as_ref(), &ts, &bump])
}

fn transfer_user<'info>(
    tp: &Program<'info, Token>,
    from: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    user: &Signer<'info>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::transfer(
        CpiContext::new(
            tp.to_account_info(),
            Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: user.to_account_info() },
        ),
        amount,
    )
}

fn transfer_market<'info>(
    tp: &Program<'info, Token>,
    m: &Account<'info, SwingMarket>,
    from: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    amount: u64,
) -> Result<()> {
    with_market_seeds(m, |seeds| {
        token::transfer(
            CpiContext::new_with_signer(
                tp.to_account_info(),
                Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: m.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    })
}

fn mint_market<'info>(
    tp: &Program<'info, Token>,
    m: &Account<'info, SwingMarket>,
    mint: &Account<'info, Mint>,
    to: &Account<'info, TokenAccount>,
    amount: u64,
) -> Result<()> {
    with_market_seeds(m, |seeds| {
        token::mint_to(
            CpiContext::new_with_signer(
                tp.to_account_info(),
                MintTo { mint: mint.to_account_info(), to: to.to_account_info(), authority: m.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    })
}

fn burn_market<'info>(
    tp: &Program<'info, Token>,
    m: &Account<'info, SwingMarket>,
    mint: &Account<'info, Mint>,
    from: &Account<'info, TokenAccount>,
    amount: u64,
) -> Result<()> {
    with_market_seeds(m, |seeds| {
        token::burn(
            CpiContext::new_with_signer(
                tp.to_account_info(),
                Burn { mint: mint.to_account_info(), from: from.to_account_info(), authority: m.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    })
}

fn burn_user<'info>(
    tp: &Program<'info, Token>,
    mint: &Account<'info, Mint>,
    from: &Account<'info, TokenAccount>,
    user: &Signer<'info>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::burn(
        CpiContext::new(
            tp.to_account_info(),
            Burn { mint: mint.to_account_info(), from: from.to_account_info(), authority: user.to_account_info() },
        ),
        amount,
    )
}

fn book_err(e: BookError) -> Error {
    match e {
        BookError::BadAccount | BookError::AlreadyInitialized => SwingError::BadBook,
        BookError::BookFull => SwingError::BookFull,
        BookError::TooManyOrders => SwingError::TooManyOrders,
        BookError::PostOnlyWouldCross => SwingError::PostOnlyWouldCross,
        BookError::FillOrKillNotFilled => SwingError::FillOrKillNotFilled,
        BookError::SelfTradeAbort => SwingError::SelfTrade,
        BookError::ZeroSize | BookError::BadPrice => SwingError::BadPrice,
    }
    .into()
}

// ---------------------------------------------------------------------------------------------
// Instruction arguments

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Action {
    Buy,
    Sell,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    Up,
    Down,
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
    pub action: Action,
    pub outcome: Outcome,
    /// The token's own price in cents, 1..=99. Ignored for Market.
    pub price: u8,
    pub shares: u64,
    pub kind: OrderType,
    /// FillOrKill: the least that must fill (0 = all).
    pub min_fill_shares: u64,
    /// 0 = no expiry.
    pub last_valid_slot: u64,
    /// 0 = no cap.
    pub match_limit: u32,
    pub self_trade: SelfTradeMode,
}

// ---------------------------------------------------------------------------------------------
// Accounts

#[account]
#[derive(InitSpace)]
pub struct SwingConfig {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    /// The oracle key: it may record a price to beat, as the keeper may.
    pub resolver: Pubkey,
    pub mint: Pubkey,
    pub treasury: Pubkey,
    pub feed_program: Pubkey,
    pub fee_rate_bps: u16,
    pub window_s: u32,
    pub paused: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct SwingMarket {
    pub kind: u8,
    pub feed: Pubkey,
    /// Unused (kept for the account's layout).
    pub reserved_a: [u8; 32],
    pub reserved_b: [u8; 32],
    pub start_ts: i64,
    pub end_ts: i64,
    pub up_mint: Pubkey,
    pub down_mint: Pubkey,
    pub vault: Pubkey,
    pub up_escrow: Pubkey,
    pub down_escrow: Pubkey,
    pub book: Pubkey,
    pub beat_ppm: u32,
    /// publish_ts of the sample the price to beat came from; 0 until recorded.
    pub beat_ts: i64,
    pub final_ppm: u32,
    pub final_ts: i64,
    pub status: u8,
    /// The clock's drift in `beat_ppm` (what `record_beat` added to the start's TWAP). Windows
    /// recorded before it existed read 0 here: their price to beat was the start.
    pub drift_ppm: i32,
    pub reserved_c: [u8; 28],
    pub bump: u8,
}

/// What fills have credited to one wallet as a maker in one market.
#[account]
#[derive(InitSpace)]
pub struct SwingBalance {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub usdc: u64,
    pub up: u64,
    pub down: u64,
    pub bump: u8,
}

impl SwingBalance {
    fn credit(&mut self, e: Escrow) {
        self.usdc += e.usdc;
        self.up += e.up;
        self.down += e.down;
    }
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + SwingConfig::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, SwingConfig>,
    pub mint: Account<'info, Mint>,
    #[account(token::mint = mint)]
    pub treasury: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, SwingConfig>,
}

#[derive(Accounts)]
#[instruction(start_ts: i64)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub keeper: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = keeper, has_one = mint)]
    pub config: Box<Account<'info, SwingConfig>>,
    pub feed: Box<Account<'info, Feed>>,
    #[account(
        init, payer = keeper, space = 8 + SwingMarket::INIT_SPACE,
        seeds = [b"market", feed.key().as_ref(), &start_ts.to_le_bytes()], bump,
    )]
    pub market: Box<Account<'info, SwingMarket>>,
    #[account(init, payer = keeper, seeds = [b"up", market.key().as_ref()], bump, mint::decimals = 6, mint::authority = market)]
    pub up_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = keeper, seeds = [b"down", market.key().as_ref()], bump, mint::decimals = 6, mint::authority = market)]
    pub down_mint: Box<Account<'info, Mint>>,
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: a zeroed account owned by this program; checked and initialised in the handler.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateMarketVaults<'info> {
    #[account(mut)]
    pub keeper: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = keeper, has_one = mint)]
    pub config: Box<Account<'info, SwingConfig>>,
    #[account(mut, has_one = up_mint, has_one = down_mint)]
    pub market: Box<Account<'info, SwingMarket>>,
    pub up_mint: Box<Account<'info, Mint>>,
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = keeper, seeds = [b"vault", market.key().as_ref()], bump, token::mint = mint, token::authority = market)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = keeper, seeds = [b"up_escrow", market.key().as_ref()], bump, token::mint = up_mint, token::authority = market)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = keeper, seeds = [b"down_escrow", market.key().as_ref()], bump, token::mint = down_mint, token::authority = market)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    pub mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SplitMerge<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, SwingConfig>>,
    #[account(has_one = up_mint, has_one = down_mint, has_one = vault)]
    pub market: Box<Account<'info, SwingMarket>>,
    #[account(mut)]
    pub up_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.mint, token::authority = user)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = up_mint, token::authority = user)]
    pub user_up: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = down_mint, token::authority = user)]
    pub user_down: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct PlaceOrder<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = treasury)]
    pub config: Box<Account<'info, SwingConfig>>,
    #[account(has_one = up_mint, has_one = down_mint, has_one = vault, has_one = up_escrow, has_one = down_escrow, has_one = book)]
    pub market: Box<Account<'info, SwingMarket>>,
    /// CHECK: the market's book, checked by `has_one` and the book's own header.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub up_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = config.mint, token::authority = user)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = up_mint, token::authority = user)]
    pub user_up: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = down_mint, token::authority = user)]
    pub user_down: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = user, space = 8 + SwingBalance::INIT_SPACE,
        seeds = [b"balance", market.key().as_ref(), user.key().as_ref()], bump,
    )]
    pub balance: Box<Account<'info, SwingBalance>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PlaceOrderAcct<'info> {
    /// The trading account's owner or its trading key (the one-tap session key).
    pub actor: Signer<'info>,
    /// Funds the balance account's rent: anyone, such as a Kora fee payer.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = treasury)]
    pub config: Box<Account<'info, SwingConfig>>,
    #[account(has_one = up_mint, has_one = down_mint, has_one = vault, has_one = up_escrow, has_one = down_escrow, has_one = book)]
    pub market: Box<Account<'info, SwingMarket>>,
    /// CHECK: the market's book, checked by `has_one` and the book's own header.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub up_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    /// The owner's Perps cross account, which pays and is paid. Perps checks the signer again.
    #[account(
        mut,
        constraint = trader.subaccount == 0 && (actor.key() == trader.authority || actor.key() == trader.position_authority) @ SwingError::Unauthorized,
    )]
    pub trader: Box<Account<'info, perps::Trader>>,
    #[account(
        init_if_needed, payer = payer, space = 8 + SwingBalance::INIT_SPACE,
        seeds = [b"balance", market.key().as_ref(), trader.authority.as_ref()], bump,
    )]
    pub balance: Box<Account<'info, SwingBalance>>,
    /// CHECK: Perps' config, checked by Perps.
    pub perps_config: UncheckedAccount<'info>,
    /// CHECK: Perps' vault, checked by Perps.
    #[account(mut)]
    pub perps_vault: UncheckedAccount<'info>,
    pub perps_program: Program<'info, perps::program::Perps>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    pub caller: Signer<'info>,
    #[account(has_one = up_mint, has_one = down_mint, has_one = vault, has_one = up_escrow, has_one = down_escrow)]
    pub market: Box<Account<'info, SwingMarket>>,
    #[account(mut)]
    pub up_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"balance", market.key().as_ref(), balance.owner.as_ref()], bump = balance.bump)]
    pub balance: Box<Account<'info, SwingBalance>>,
    /// The owner's cross account in portfolio 0 (so a market maker's own Perps book is never paid into).
    #[account(
        mut,
        constraint = trader.authority == balance.owner && trader.portfolio == 0 && trader.subaccount == 0 @ SwingError::WrongAccount,
    )]
    pub trader: Box<Account<'info, perps::Trader>>,
    /// CHECK: Perps' config, checked by Perps.
    pub perps_config: UncheckedAccount<'info>,
    /// CHECK: Perps' vault, checked by Perps.
    #[account(mut)]
    pub perps_vault: UncheckedAccount<'info>,
    pub perps_program: Program<'info, perps::program::Perps>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    pub user: Signer<'info>,
    #[account(has_one = vault, has_one = up_escrow, has_one = down_escrow, has_one = book)]
    pub market: Box<Account<'info, SwingMarket>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.mint, token::authority = user)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.up_mint, token::authority = user)]
    pub user_up: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.down_mint, token::authority = user)]
    pub user_down: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    pub user: Signer<'info>,
    #[account(has_one = vault, has_one = up_escrow, has_one = down_escrow)]
    pub market: Box<Account<'info, SwingMarket>>,
    #[account(mut, seeds = [b"balance", market.key().as_ref(), user.key().as_ref()], bump = balance.bump)]
    pub balance: Box<Account<'info, SwingBalance>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.mint, token::authority = user)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.up_mint, token::authority = user)]
    pub user_up: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.down_mint, token::authority = user)]
    pub user_down: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CloseWindow<'info> {
    #[account(mut)]
    pub keeper: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = keeper, has_one = treasury)]
    pub config: Box<Account<'info, SwingConfig>>,
    #[account(mut, close = keeper, has_one = up_mint, has_one = down_mint, has_one = vault, has_one = up_escrow, has_one = down_escrow, has_one = book)]
    pub market: Box<Account<'info, SwingMarket>>,
    /// CHECK: the market's book, checked by `has_one`.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    pub up_mint: Box<Account<'info, Mint>>,
    pub down_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub up_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub down_escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Record<'info> {
    #[account(mut, has_one = feed)]
    pub market: Box<Account<'info, SwingMarket>>,
    pub feed: Box<Account<'info, Feed>>,
}

#[derive(Accounts)]
pub struct RecordBeat<'info> {
    /// The keeper or the oracle (`config.resolver`).
    pub recorder: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, SwingConfig>>,
    #[account(mut, has_one = feed)]
    pub market: Box<Account<'info, SwingMarket>>,
    pub feed: Box<Account<'info, Feed>>,
}

// ---------------------------------------------------------------------------------------------
// Events and errors

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub kind: u8,
    pub feed: Pubkey,
    pub start_ts: i64,
    pub end_ts: i64,
}
#[event]
pub struct WindowClosed {
    pub market: Pubkey,
}
#[event]
pub struct SplitMerged {
    pub market: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
    pub split: bool,
}
#[event]
pub struct OrderPlaced {
    pub market: Pubkey,
    pub user: Pubkey,
    pub order_id: u64,
    pub tag: u32,
    pub up_price_cents: u8,
    pub shares: u64,
    pub filled: u64,
    pub rested: u64,
    pub fee: u64,
}
#[event]
pub struct Filled {
    pub market: Pubkey,
    pub maker: Pubkey,
    pub taker: Pubkey,
    pub maker_order_id: u64,
    pub maker_tag: u32,
    pub taker_tag: u32,
    pub up_price_cents: u8,
    pub shares: u64,
}
#[event]
pub struct OrderCancelled {
    pub market: Pubkey,
    pub user: Pubkey,
    pub order_id: u64,
    pub shares: u64,
}
#[event]
pub struct Claimed {
    pub market: Pubkey,
    pub user: Pubkey,
    pub usdc: u64,
    pub up: u64,
    pub down: u64,
}
#[event]
pub struct BeatRecorded {
    pub market: Pubkey,
    /// The price to beat: `start_ppm + drift_ppm`.
    pub beat_ppm: u32,
    /// The Feed's TWAP at the start.
    pub start_ppm: u32,
    pub drift_ppm: i32,
    pub ts: i64,
}
#[event]
pub struct Resolved {
    pub market: Pubkey,
    pub status: u8,
    pub beat_ppm: u32,
    pub final_ppm: u32,
}
#[event]
pub struct Settled {
    pub market: Pubkey,
    pub user: Pubkey,
    pub up: u64,
    pub down: u64,
    pub paid: u64,
}
#[event]
pub struct Redeemed {
    pub market: Pubkey,
    pub user: Pubkey,
    pub up_amount: u64,
    pub down_amount: u64,
    pub paid: u64,
}

#[error_code]
pub enum SwingError {
    #[msg("Bad parameters")]
    BadParams,
    #[msg("Paused")]
    Paused,
    #[msg("The Feed is not Live")]
    FeedNotLive,
    #[msg("start_ts must be aligned to the window and in the future")]
    BadWindow,
    #[msg("The market is not trading")]
    NotTrading,
    #[msg("Price must be 1 to 99 cents")]
    BadPrice,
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
    #[msg("Account belongs to another market")]
    WrongMarket,
    #[msg("A maker's balance account is missing")]
    MissingMaker,
    #[msg("Order not found")]
    OrderNotFound,
    #[msg("Price to beat already recorded")]
    AlreadyRecorded,
    #[msg("Too early")]
    TooEarly,
    #[msg("No Live sample in the window")]
    NoSample,
    #[msg("Price to beat not recorded")]
    NoBeat,
    #[msg("Market can't be resolved 50/50 yet")]
    NotInvalid,
    #[msg("Market not resolved")]
    NotResolved,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Not enough shares to sell")]
    NotEnoughShares,
    #[msg("Only the account's owner or its trading key can trade it")]
    Unauthorized,
    #[msg("That isn't the owner's trading account")]
    WrongAccount,
    #[msg("Orders from a trading account take liquidity only (IOC, FOK or Market)")]
    TakeOnly,
    #[msg("Orders that can take go through the relay")]
    NotRelayed,
    #[msg("Shares, resting orders or money are still in this window")]
    StillHeld,
    #[msg("Only the keeper or the oracle records a price to beat")]
    NotRecorder,
    #[msg("Too late to record the price to beat")]
    RecordTooLate,
}
