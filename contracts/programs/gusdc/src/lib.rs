//! gUSDC: Momentum's devnet dollar. A plain SPL token (6 decimals) whose mint authority is this
//! program. The admin (the keeper's key) can mint any amount for house liquidity; anyone can take
//! the faucet once a day.
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount};

declare_id!("84RWTE3Xw1a8LCrPwKzzbWAR4adJc6tKqw8uDRdFTRd5");

pub const DECIMALS: u8 = 6;
/// 100 gUSDC.
pub const DEFAULT_FAUCET: u64 = 100_000_000;
pub const DAY: i64 = 86_400;

#[program]
pub mod gusdc {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.mint = ctx.accounts.mint.key();
        c.faucet_amount = DEFAULT_FAUCET;
        c.bump = ctx.bumps.config;
        c.mint_bump = ctx.bumps.mint;
        Ok(())
    }

    pub fn set_admin(ctx: Context<AdminOnly>, admin: Pubkey) -> Result<()> {
        ctx.accounts.config.admin = admin;
        Ok(())
    }

    pub fn set_faucet_amount(ctx: Context<AdminOnly>, amount: u64) -> Result<()> {
        ctx.accounts.config.faucet_amount = amount;
        Ok(())
    }

    /// Admin only: mint any amount to any token account of this mint.
    pub fn mint_to(ctx: Context<AdminMint>, amount: u64) -> Result<()> {
        mint(&ctx.accounts.config, &ctx.accounts.mint, &ctx.accounts.to, &ctx.accounts.token_program, amount)?;
        emit!(Minted { to: ctx.accounts.to.key(), amount, faucet: false });
        Ok(())
    }

    /// Anyone: `faucet_amount` once per UTC day, to their own token account.
    pub fn faucet(ctx: Context<Faucet>) -> Result<()> {
        let day = Clock::get()?.unix_timestamp / DAY;
        let claim = &mut ctx.accounts.claim;
        require!(claim.last_day != day || claim.count == 0, GusdcError::AlreadyClaimedToday);
        claim.wallet = ctx.accounts.user.key();
        claim.last_day = day;
        claim.count = claim.count.saturating_add(1);
        claim.bump = ctx.bumps.claim;
        let amount = ctx.accounts.config.faucet_amount;
        mint(&ctx.accounts.config, &ctx.accounts.mint, &ctx.accounts.to, &ctx.accounts.token_program, amount)?;
        emit!(Minted { to: ctx.accounts.to.key(), amount, faucet: true });
        Ok(())
    }
}

fn mint<'info>(
    config: &Account<'info, Config>,
    mint: &Account<'info, Mint>,
    to: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    let seeds: &[&[u8]] = &[b"config", &[config.bump]];
    token::mint_to(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            MintTo { mint: mint.to_account_info(), to: to.to_account_info(), authority: config.to_account_info() },
            &[seeds],
        ),
        amount,
    )
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub faucet_amount: u64,
    pub bump: u8,
    pub mint_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct FaucetClaim {
    pub wallet: Pubkey,
    pub last_day: i64,
    pub count: u32,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(
        init, payer = admin, seeds = [b"mint"], bump,
        mint::decimals = DECIMALS, mint::authority = config,
    )]
    pub mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct AdminMint<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin, has_one = mint)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    pub user: Signer<'info>,
    /// Funds the rent of the claim record and the wallet's token account (made here if missing):
    /// the user, or a fee payer such as Kora, so a new wallet needs no SOL.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = mint)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(init_if_needed, payer = payer, associated_token::mint = mint, associated_token::authority = user)]
    pub to: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = payer, space = 8 + FaucetClaim::INIT_SPACE,
        seeds = [b"claim", user.key().as_ref()], bump,
    )]
    pub claim: Box<Account<'info, FaucetClaim>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct Minted {
    pub to: Pubkey,
    pub amount: u64,
    pub faucet: bool,
}

#[error_code]
pub enum GusdcError {
    #[msg("This wallet already took today's faucet")]
    AlreadyClaimedToday,
}
