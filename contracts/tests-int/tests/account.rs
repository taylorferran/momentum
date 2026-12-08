//! One account for everything: a wallet deposits into its Perps cross account once, and its
//! one-tap session key trades Swing and Perps from it, with a fee payer (Kora's role) covering
//! every fee and every rent, and Swing winnings paid back into the account by `settle`.
mod common;

use common::*;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};
use swing::{Action, OrderType, Outcome, PlaceOrderArgs, SelfTradeMode};

const CENT: u64 = 10_000;
const SHARE: u64 = 1_000_000;

fn swing_cfg() -> Pubkey {
    pda(&[b"config"], &swing::ID)
}
fn perps_cfg() -> Pubkey {
    pda(&[b"config"], &perps::ID)
}
fn perps_vault() -> Pubkey {
    pda(&[b"vault"], &perps::ID)
}
fn trader_pda(owner: &Pubkey, portfolio: u8, sub: u8) -> Pubkey {
    pda(&[b"trader", owner.as_ref(), &[portfolio], &[sub]], &perps::ID)
}

struct Mkt {
    key: Pubkey,
    book: Pubkey,
    up: Pubkey,
    down: Pubkey,
    vault: Pubkey,
    up_escrow: Pubkey,
    down_escrow: Pubkey,
}

fn setup(env: &mut Env) {
    let a = env.admin.pubkey();
    env.ok(
        &[ix(
            swing::ID,
            swing::accounts::InitConfig { admin: a, config: swing_cfg(), mint: env.mint, treasury: env.treasury, system_program: system_program::ID },
            swing::instruction::InitConfig { keeper: a, resolver: env.oracle.pubkey(), fee_rate_bps: 500, window_s: 300 },
        )],
        &[],
    );
    let bs = trader_pda(&a, 9, 0);
    env.ok(
        &[ix(
            perps::ID,
            perps::accounts::InitConfig {
                admin: a,
                config: perps_cfg(),
                mint: env.mint,
                treasury: env.treasury,
                vault: perps_vault(),
                token_program: anchor_spl::token::ID,
                system_program: system_program::ID,
                rent: solana_sdk::sysvar::rent::ID,
            },
            perps::instruction::InitConfig { keeper: a, backstop: bs },
        )],
        &[],
    );
    env.ok(
        &[ix(
            perps::ID,
            perps::accounts::CreateTrader { authority: a, payer: a, trader: bs, system_program: system_program::ID },
            perps::instruction::CreateTrader { portfolio: 9, subaccount: 0 },
        )],
        &[],
    );
}

fn create_market(env: &mut Env, start: i64) -> Mkt {
    let key = pda(&[b"market", env.feed.as_ref(), &start.to_le_bytes()], &swing::ID);
    let m = Mkt {
        key,
        book: env.raw_account(&swing::ID, swing::BOOK_LEN),
        up: pda(&[b"up", key.as_ref()], &swing::ID),
        down: pda(&[b"down", key.as_ref()], &swing::ID),
        vault: pda(&[b"vault", key.as_ref()], &swing::ID),
        up_escrow: pda(&[b"up_escrow", key.as_ref()], &swing::ID),
        down_escrow: pda(&[b"down_escrow", key.as_ref()], &swing::ID),
    };
    let a = env.admin.pubkey();
    let create = ix(
        swing::ID,
        swing::accounts::CreateMarket {
            keeper: a,
            config: swing_cfg(),
            feed: env.feed,
            market: key,
            up_mint: m.up,
            down_mint: m.down,
            mint: env.mint,
            book: m.book,
            token_program: anchor_spl::token::ID,
            system_program: system_program::ID,
        },
        swing::instruction::CreateMarket { start_ts: start },
    );
    let vaults = ix(
        swing::ID,
        swing::accounts::CreateMarketVaults {
            keeper: a,
            config: swing_cfg(),
            market: key,
            up_mint: m.up,
            down_mint: m.down,
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            mint: env.mint,
            token_program: anchor_spl::token::ID,
            system_program: system_program::ID,
        },
        swing::instruction::CreateMarketVaults {},
    );
    env.ok(&[create, vaults], &[]);
    m
}

fn balance_pda(m: &Mkt, owner: &Pubkey) -> Pubkey {
    pda(&[b"balance", m.key.as_ref(), owner.as_ref()], &swing::ID)
}

fn args(action: Action, outcome: Outcome, price: u8, shares: u64, kind: OrderType) -> PlaceOrderArgs {
    PlaceOrderArgs { action, outcome, price, shares, kind, min_fill_shares: 0, last_valid_slot: 0, match_limit: 0, self_trade: SelfTradeMode::CancelProvide }
}

/// A wallet order (the house's way): resting limit orders from its own token accounts.
fn wallet_order(env: &mut Env, m: &Mkt, u: &Keypair, a: PlaceOrderArgs, makers: &[&Keypair]) -> Instruction {
    let take = !matches!(a.kind, OrderType::PostOnly);
    let (usdc, up, down) = (env.ata(&u.pubkey()), env.ata_of(&u.pubkey(), &m.up), env.ata_of(&u.pubkey(), &m.down));
    let i = ix(
        swing::ID,
        swing::accounts::PlaceOrder {
            user: u.pubkey(),
            config: swing_cfg(),
            market: m.key,
            book: m.book,
            up_mint: m.up,
            down_mint: m.down,
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            user_usdc: usdc,
            user_up: up,
            user_down: down,
            treasury: env.treasury,
            balance: balance_pda(m, &u.pubkey()),
            token_program: anchor_spl::token::ID,
            system_program: system_program::ID,
        },
        swing::instruction::PlaceOrder { args: a },
    );
    let extra: Vec<Pubkey> = makers.iter().map(|k| balance_pda(m, &k.pubkey())).collect();
    let i = with_remaining(i, &extra);
    if take { relayed(i) } else { i }
}

/// An order from a trading account, signed by `actor` and paid for by `payer`.
fn acct_order(env: &Env, m: &Mkt, owner: &Pubkey, actor: &Pubkey, payer: &Pubkey, a: PlaceOrderArgs, makers: &[&Keypair]) -> Instruction {
    let i = ix(
        swing::ID,
        swing::accounts::PlaceOrderAcct {
            actor: *actor,
            payer: *payer,
            config: swing_cfg(),
            market: m.key,
            book: m.book,
            up_mint: m.up,
            down_mint: m.down,
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            treasury: env.treasury,
            trader: trader_pda(owner, 0, 0),
            balance: balance_pda(m, owner),
            perps_config: perps_cfg(),
            perps_vault: perps_vault(),
            perps_program: perps::ID,
            token_program: anchor_spl::token::ID,
            system_program: system_program::ID,
        },
        swing::instruction::PlaceOrderAcct { args: a },
    );
    let extra: Vec<Pubkey> = makers.iter().map(|k| balance_pda(m, &k.pubkey())).collect();
    relayed(with_remaining(i, &extra))
}

fn settle_ix(m: &Mkt, owner: &Pubkey, caller: &Pubkey) -> Instruction {
    ix(
        swing::ID,
        swing::accounts::Settle {
            caller: *caller,
            market: m.key,
            up_mint: m.up,
            down_mint: m.down,
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            balance: balance_pda(m, owner),
            trader: trader_pda(owner, 0, 0),
            perps_config: perps_cfg(),
            perps_vault: perps_vault(),
            perps_program: perps::ID,
            token_program: anchor_spl::token::ID,
        },
        swing::instruction::Settle {},
    )
}

fn collateral(env: &Env, t: &Pubkey) -> i64 {
    env.get::<perps::Trader>(t).collateral
}

fn fee(shares: u64, cents: u64) -> u64 {
    swing::taker_fee(shares, cents, 500)
}

#[test]
fn one_account_trades_swing_with_a_session_key_and_no_sol() {
    let mut env = Env::new();
    setup(&mut env);
    // Kora's role: pays every fee and rent. The fan and the session key hold no SOL.
    let relayer = env.user(0);
    let fan = Keypair::new();
    let session = Keypair::new();
    let fan_usdc = env.ata(&fan.pubkey());
    env.mint_to(&fan_usdc, 100 * USDC);

    // One approval from the wallet: open the account, deposit, hand trading to the session key.
    let cross = trader_pda(&fan.pubkey(), 0, 0);
    let open = ix(
        perps::ID,
        perps::accounts::CreateTrader { authority: fan.pubkey(), payer: relayer.pubkey(), trader: cross, system_program: system_program::ID },
        perps::instruction::CreateTrader { portfolio: 0, subaccount: 0 },
    );
    let deposit = ix(
        perps::ID,
        perps::accounts::Funds {
            authority: fan.pubkey(),
            config: perps_cfg(),
            trader: cross,
            vault: perps_vault(),
            user_usdc: fan_usdc,
            token_program: anchor_spl::token::ID,
        },
        perps::instruction::Deposit { amount: 100 * USDC },
    );
    let delegate = ix(
        perps::ID,
        perps::accounts::Owner { authority: fan.pubkey(), trader: cross },
        perps::instruction::Delegate { position_authority: session.pubkey() },
    );
    env.ok(&[open, deposit, delegate], &[&relayer, &fan]);
    assert_eq!(collateral(&env, &cross), 100 * USDC as i64);

    // A window with the house (bob) bidding Down at 60c: buying Up at 40c mints a pair.
    let start = T0 + 300;
    let m = create_market(&mut env, start);
    let bob = env.user(100 * USDC);
    let i = wallet_order(&mut env, &m, &bob, args(Action::Buy, Outcome::Down, 60, 10, OrderType::Limit), &[]);
    env.ok(&[i], &[&bob]);

    // The session key buys 10 Up from the account, one tap, no SOL anywhere.
    let i = acct_order(&env, &m, &fan.pubkey(), &session.pubkey(), &relayer.pubkey(), args(Action::Buy, Outcome::Up, 45, 10, OrderType::ImmediateOrCancel), &[&bob]);
    env.ok(&[i], &[&relayer, &session]);
    let paid = 10 * 40 * CENT + fee(10, 40);
    assert_eq!(collateral(&env, &cross), (100 * USDC - paid) as i64, "40c a share plus the fee, from the account");
    let b: swing::SwingBalance = env.get(&balance_pda(&m, &fan.pubkey()));
    assert_eq!((b.owner, b.up, b.down, b.usdc), (fan.pubkey(), 10 * SHARE, 0, 0));
    assert_eq!(env.balance(&m.up_escrow), 10 * SHARE, "the shares are held in the escrow");

    // Someone else's key can't trade the account.
    let stranger = Keypair::new();
    let i = acct_order(&env, &m, &fan.pubkey(), &stranger.pubkey(), &relayer.pubkey(), args(Action::Buy, Outcome::Up, 45, 1, OrderType::ImmediateOrCancel), &[&bob]);
    assert!(env.fail(&[i], &[&relayer, &stranger]).contains("Unauthorized"));
    // Nor rest an order (take only), nor sell shares it doesn't hold.
    let i = acct_order(&env, &m, &fan.pubkey(), &session.pubkey(), &relayer.pubkey(), args(Action::Buy, Outcome::Up, 30, 1, OrderType::Limit), &[]);
    assert!(env.fail(&[i], &[&relayer, &session]).contains("TakeOnly"));
    let i = acct_order(&env, &m, &fan.pubkey(), &session.pubkey(), &relayer.pubkey(), args(Action::Sell, Outcome::Up, 1, 11, OrderType::ImmediateOrCancel), &[]);
    assert!(env.fail(&[i], &[&relayer, &session]).contains("NotEnoughShares"));

    // Carol bids 50c for 4 Up; the session key sells 4 and the money goes straight back.
    let carol = env.user(100 * USDC);
    let i = wallet_order(&mut env, &m, &carol, args(Action::Buy, Outcome::Up, 50, 4, OrderType::Limit), &[]);
    env.ok(&[i], &[&carol]);
    let before = collateral(&env, &cross);
    let i = acct_order(&env, &m, &fan.pubkey(), &session.pubkey(), &relayer.pubkey(), args(Action::Sell, Outcome::Up, 50, 4, OrderType::ImmediateOrCancel), &[&carol]);
    env.ok(&[i], &[&relayer, &session]);
    assert_eq!(collateral(&env, &cross) - before, (4 * 50 * CENT - fee(4, 50)) as i64);
    assert_eq!(env.get::<swing::SwingBalance>(&balance_pda(&m, &fan.pubkey())).up, 6 * SHARE);

    // Up wins. Anyone settles (the keeper), and the 6 remaining shares pay $6 into the account.
    env.set_time(start + 2);
    env.publish(500_000, start + 2);
    env.ok(&[ix(swing::ID, swing::accounts::RecordBeat { recorder: env.admin.pubkey(), config: swing_cfg(), market: m.key, feed: env.feed }, swing::instruction::RecordBeat { drift_ppm: 0 })], &[]);
    let early = settle_ix(&m, &fan.pubkey(), &relayer.pubkey());
    assert!(env.fail(&[early], &[&relayer]).contains("NotResolved"));
    env.set_time(start + 301);
    env.publish(510_000, start + 301);
    env.ok(&[ix(swing::ID, swing::accounts::Record { market: m.key, feed: env.feed }, swing::instruction::Resolve {})], &[]);
    let before = collateral(&env, &cross);
    env.ok(&[settle_ix(&m, &fan.pubkey(), &relayer.pubkey())], &[&relayer]);
    assert_eq!(collateral(&env, &cross) - before, 6 * USDC as i64);
    let b: swing::SwingBalance = env.get(&balance_pda(&m, &fan.pubkey()));
    assert_eq!((b.up, b.down, b.usdc), (0, 0, 0));
    // Settling again pays nothing.
    env.ok(&[settle_ix(&m, &fan.pubkey(), &relayer.pubkey())], &[&relayer]);
    assert_eq!(collateral(&env, &cross) - before, 6 * USDC as i64);

    // The session key can open and fund an isolated account (Lock profit), but never withdraw.
    let iso = trader_pda(&fan.pubkey(), 0, 1);
    let create = ix(
        perps::ID,
        perps::accounts::CreateIsolated { signer: session.pubkey(), payer: relayer.pubkey(), cross, isolated: iso, system_program: system_program::ID },
        perps::instruction::CreateIsolated { subaccount: 1 },
    );
    let fund = ix(
        perps::ID,
        perps::accounts::FundIsolated { authority: session.pubkey(), config: perps_cfg(), cross, isolated: iso },
        perps::instruction::FundIsolated { amount: 5 * USDC },
    );
    env.ok(&[create, fund], &[&relayer, &session]);
    let t: perps::Trader = env.get(&iso);
    assert_eq!((t.authority, t.position_authority, t.collateral), (fan.pubkey(), session.pubkey(), 5 * USDC as i64));
    let session_usdc = env.ata(&session.pubkey());
    let steal = ix(
        perps::ID,
        perps::accounts::Funds {
            authority: session.pubkey(),
            config: perps_cfg(),
            trader: cross,
            vault: perps_vault(),
            user_usdc: session_usdc,
            token_program: anchor_spl::token::ID,
        },
        perps::instruction::Withdraw { amount: 1 },
    );
    env.fail(&[steal], &[&relayer, &session]);

    // swing_pay can't be called directly: only a Swing market's signature unlocks it.
    let direct = ix(
        perps::ID,
        perps::accounts::SwingPay {
            actor: session.pubkey(),
            swing_market: session.pubkey(),
            config: perps_cfg(),
            trader: cross,
            vault: perps_vault(),
            dest: session_usdc,
            token_program: anchor_spl::token::ID,
        },
        perps::instruction::SwingPay { amount: USDC },
    );
    env.fail(&[direct], &[&relayer, &session]);
}
