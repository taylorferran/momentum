//! Feed: a game's live win chance, the median of World, Polymarket and Kalshi, published by one
//! oracle key (docs/contracts.md §3). Swing and Perps read these accounts.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hash;

declare_id!("Pui25hqNnTZ8sdGA6GBw11665xsv5YSo9nWowdRJvoq");

pub const PPM: u32 = 1_000_000;
pub const HISTORY: usize = 64;
pub const MAX_FUTURE_S: i64 = 5;

pub const STATUS_LIVE: u8 = 0;
pub const STATUS_HALTED: u8 = 1;
pub const STATUS_FINAL: u8 = 2;

/// Outcomes 0 home, 1 away, 2 draw are the results; 3 is the share, the game's one number
/// (the home side's win chance plus half the draw), which settles at 50% on a draw.
pub const OUTCOME_SHARE: u8 = 3;

pub const PLAY_HOME_SCORED: u8 = 1;
pub const PLAY_AWAY_SCORED: u8 = 2;
pub const PLAY_PERIOD_ENDED: u8 = 3;
pub const PLAY_PERIOD_STARTED: u8 = 4;

/// `sha256(game_id)[..16]`, the seed that names a game.
pub fn game_hash(game_id: &str) -> [u8; 16] {
    let h = hash(game_id.as_bytes()).to_bytes();
    let mut out = [0u8; 16];
    out.copy_from_slice(&h[..16]);
    out
}

#[program]
pub mod feed {
    use super::*;

    pub fn init_config(ctx: Context<InitConfig>, oracle: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.oracle = oracle;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_oracle(ctx: Context<AdminConfig>, oracle: Pubkey) -> Result<()> {
        ctx.accounts.config.oracle = oracle;
        Ok(())
    }

    pub fn create_feed(ctx: Context<CreateFeed>, game_hash: [u8; 16], outcome: u8, game_id: String) -> Result<()> {
        require!(outcome <= OUTCOME_SHARE, FeedError::BadOutcome);
        require!(game_id.len() <= 40, FeedError::GameIdTooLong);
        require!(crate::game_hash(&game_id) == game_hash, FeedError::BadGameHash);
        let f = &mut ctx.accounts.feed;
        f.game_id[..game_id.len()].copy_from_slice(game_id.as_bytes());
        f.game_hash = game_hash;
        f.outcome = outcome;
        f.status = STATUS_HALTED;
        f.bump = ctx.bumps.feed;
        emit!(FeedCreated { feed: f.key(), game_hash, outcome });
        Ok(())
    }

    pub fn publish(ctx: Context<Oracle>, price: u32, twap: u32, spread: u32, venues: u8, ts: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let f = &mut ctx.accounts.feed;
        require!(f.status != STATUS_FINAL, FeedError::Final);
        require!(price <= PPM && twap <= PPM && spread <= PPM, FeedError::BadPrice);
        require!(ts > f.publish_ts && ts <= now + MAX_FUTURE_S, FeedError::BadTimestamp);
        require!((venues & 0b111).count_ones() >= 2, FeedError::TooFewVenues);
        f.price_ppm = price;
        f.twap_ppm = twap;
        f.spread_ppm = spread;
        f.venues = venues;
        f.publish_ts = ts;
        f.status = STATUS_LIVE;
        f.bump_seq();
        f.push_sample();
        emit!(Published { feed: f.key(), seq: f.seq, price, twap, spread, venues, ts });
        Ok(())
    }

    /// A scoring play or a period change from the scoreboard. Halts the Feed (the goal guard)
    /// until the next `publish`.
    pub fn play(ctx: Context<Oracle>, kind: u8, score_home: u16, score_away: u16, period: u8, ts: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let f = &mut ctx.accounts.feed;
        require!(f.status != STATUS_FINAL, FeedError::Final);
        require!(ts >= f.publish_ts && ts <= now + MAX_FUTURE_S, FeedError::BadTimestamp);
        require!(period >= f.period, FeedError::BadScore);
        let ok = match kind {
            PLAY_HOME_SCORED => score_home > f.score_home && score_away == f.score_away,
            PLAY_AWAY_SCORED => score_away > f.score_away && score_home == f.score_home,
            PLAY_PERIOD_ENDED | PLAY_PERIOD_STARTED => score_home == f.score_home && score_away == f.score_away,
            _ => return err!(FeedError::BadPlay),
        };
        require!(ok, FeedError::BadScore);
        f.score_home = score_home;
        f.score_away = score_away;
        f.period = period;
        f.play_seq += 1;
        f.last_play = kind;
        f.publish_ts = ts;
        f.status = STATUS_HALTED;
        f.bump_seq();
        f.push_sample();
        emit!(PlayRecorded { feed: f.key(), play_seq: f.play_seq, kind, score_home, score_away, period, ts });
        Ok(())
    }

    pub fn halt(ctx: Context<Oracle>, ts: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let f = &mut ctx.accounts.feed;
        require!(f.status != STATUS_FINAL, FeedError::Final);
        require!(ts >= f.publish_ts && ts <= now + MAX_FUTURE_S, FeedError::BadTimestamp);
        f.publish_ts = ts;
        f.status = STATUS_HALTED;
        f.bump_seq();
        f.push_sample();
        emit!(Halted { feed: f.key(), ts });
        Ok(())
    }

    /// The game is over: 0 or 100%, or for the share also 50% (a draw). Can't be undone.
    pub fn finalize(ctx: Context<Oracle>, final_ppm: u32) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let f = &mut ctx.accounts.feed;
        require!(f.status != STATUS_FINAL, FeedError::Final);
        let draw = f.outcome == OUTCOME_SHARE && final_ppm == PPM / 2;
        require!(final_ppm == 0 || final_ppm == PPM || draw, FeedError::BadPrice);
        f.final_ppm = final_ppm;
        f.price_ppm = final_ppm;
        f.twap_ppm = final_ppm;
        f.publish_ts = now.max(f.publish_ts);
        f.status = STATUS_FINAL;
        f.bump_seq();
        f.push_sample();
        emit!(Finalized { feed: f.key(), final_ppm });
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub oracle: Pubkey,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug, PartialEq, Eq)]
pub struct Sample {
    pub publish_ts: i64,
    pub price_ppm: u32,
    pub twap_ppm: u32,
    pub play_seq: u32,
    pub status: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Feed {
    pub game_id: [u8; 40],
    pub game_hash: [u8; 16],
    /// 0 home, 1 away, 2 draw.
    pub outcome: u8,
    pub price_ppm: u32,
    pub twap_ppm: u32,
    pub spread_ppm: u32,
    /// 1 World, 2 Polymarket, 4 Kalshi.
    pub venues: u8,
    pub publish_ts: i64,
    pub seq: u64,
    pub status: u8,
    pub final_ppm: u32,
    pub score_home: u16,
    pub score_away: u16,
    pub period: u8,
    pub play_seq: u32,
    pub last_play: u8,
    pub history: [Sample; HISTORY],
    /// Next slot to write in `history`.
    pub history_head: u8,
    pub history_len: u8,
    pub bump: u8,
}

impl Feed {
    fn bump_seq(&mut self) {
        self.seq += 1;
    }

    fn push_sample(&mut self) {
        let s = Sample {
            publish_ts: self.publish_ts,
            price_ppm: self.price_ppm,
            twap_ppm: self.twap_ppm,
            play_seq: self.play_seq,
            status: self.status,
        };
        self.history[self.history_head as usize] = s;
        self.history_head = ((self.history_head as usize + 1) % HISTORY) as u8;
        if (self.history_len as usize) < HISTORY {
            self.history_len += 1;
        }
    }

    pub fn is_live(&self) -> bool {
        self.status == STATUS_LIVE
    }
    pub fn is_halted(&self) -> bool {
        self.status == STATUS_HALTED
    }
    pub fn is_final(&self) -> bool {
        self.status == STATUS_FINAL
    }

    /// History, oldest first.
    pub fn samples(&self) -> impl Iterator<Item = &Sample> {
        let len = self.history_len as usize;
        let start = (self.history_head as usize + HISTORY - len) % HISTORY;
        (0..len).map(move |i| &self.history[(start + i) % HISTORY])
    }

    /// The first Live sample with `ts <= publish_ts <= ts + within`.
    pub fn first_live_between(&self, ts: i64, within: i64) -> Option<Sample> {
        self.samples()
            .find(|s| s.status == STATUS_LIVE && s.publish_ts >= ts && s.publish_ts <= ts + within)
            .copied()
    }

    /// Whether the history still reaches back to `ts`, so a missing sample there is really missing.
    pub fn covers(&self, ts: i64) -> bool {
        self.samples().next().map(|s| s.publish_ts <= ts).unwrap_or(false)
    }

    pub fn game_id_str(&self) -> String {
        let end = self.game_id.iter().position(|b| *b == 0).unwrap_or(40);
        String::from_utf8_lossy(&self.game_id[..end]).into_owned()
    }
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(game_hash: [u8; 16], outcome: u8)]
pub struct CreateFeed<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(
        init, payer = admin, space = 8 + Feed::INIT_SPACE,
        seeds = [b"feed", game_hash.as_ref(), &[outcome]], bump,
    )]
    pub feed: Box<Account<'info, Feed>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Oracle<'info> {
    pub oracle: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = oracle)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Box<Account<'info, Feed>>,
}

#[event]
pub struct FeedCreated {
    pub feed: Pubkey,
    pub game_hash: [u8; 16],
    pub outcome: u8,
}
#[event]
pub struct Published {
    pub feed: Pubkey,
    pub seq: u64,
    pub price: u32,
    pub twap: u32,
    pub spread: u32,
    pub venues: u8,
    pub ts: i64,
}
#[event]
pub struct PlayRecorded {
    pub feed: Pubkey,
    pub play_seq: u32,
    pub kind: u8,
    pub score_home: u16,
    pub score_away: u16,
    pub period: u8,
    pub ts: i64,
}
#[event]
pub struct Halted {
    pub feed: Pubkey,
    pub ts: i64,
}
#[event]
pub struct Finalized {
    pub feed: Pubkey,
    pub final_ppm: u32,
}

#[error_code]
pub enum FeedError {
    #[msg("Outcome must be 0 (home), 1 (away) or 2 (draw)")]
    BadOutcome,
    #[msg("Game id is longer than 40 bytes")]
    GameIdTooLong,
    #[msg("game_hash is not sha256(game_id)[..16]")]
    BadGameHash,
    #[msg("The Feed is Final")]
    Final,
    #[msg("Price out of range")]
    BadPrice,
    #[msg("Timestamp must move forward and not be more than 5s ahead")]
    BadTimestamp,
    #[msg("At least two venues are required")]
    TooFewVenues,
    #[msg("Unknown play kind")]
    BadPlay,
    #[msg("The score may only go up, on the side that scored")]
    BadScore,
}
