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

struct Mkt {
    key: Pubkey,
    book: Pubkey,
    up: Pubkey,
    down: Pubkey,
    vault: Pubkey,
    up_escrow: Pubkey,
    down_escrow: Pubkey,
}

fn config() -> Pubkey {
    pda(&[b"config"], &swing::ID)
}

fn setup(env: &mut Env) {
    let i = ix(
        swing::ID,
        swing::accounts::InitConfig {
            admin: env.admin.pubkey(),
            config: config(),
            mint: env.mint,
            treasury: env.treasury,
            system_program: system_program::ID,
        },
        swing::instruction::InitConfig { keeper: env.admin.pubkey(), resolver: env.oracle.pubkey(), fee_rate_bps: 500, window_s: 300 },
    );
    env.ok(&[i], &[]);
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
            config: config(),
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
            config: config(),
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

/// The user's gUSDC, Up and Down accounts.
fn atas(env: &mut Env, m: &Mkt, u: &Pubkey) -> (Pubkey, Pubkey, Pubkey) {
    (env.ata(u), env.ata_of(u, &m.up), env.ata_of(u, &m.down))
}

fn split_merge(env: &mut Env, m: &Mkt, u: &Keypair) -> swing::accounts::SplitMerge {
    let (usdc, up, down) = atas(env, m, &u.pubkey());
    swing::accounts::SplitMerge {
        user: u.pubkey(),
        config: config(),
        market: m.key,
        up_mint: m.up,
        down_mint: m.down,
        vault: m.vault,
        user_usdc: usdc,
        user_up: up,
        user_down: down,
        token_program: anchor_spl::token::ID,
    }
}

fn order(env: &mut Env, m: &Mkt, u: &Keypair, action: Action, outcome: Outcome, price: u8, shares: u64, kind: OrderType, makers: &[&Keypair]) -> Instruction {
    let take = !matches!(kind, OrderType::PostOnly);
    let (usdc, up, down) = atas(env, m, &u.pubkey());
    let i = ix(
        swing::ID,
        swing::accounts::PlaceOrder {
            user: u.pubkey(),
            config: config(),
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
        swing::instruction::PlaceOrder {
            args: PlaceOrderArgs {
                action,
                outcome,
                price,
                shares,
                kind,
                min_fill_shares: 0,
                last_valid_slot: 0,
                match_limit: 0,
                self_trade: SelfTradeMode::CancelProvide,
            },
        },
    );
    let extra: Vec<Pubkey> = makers.iter().map(|k| balance_pda(m, &k.pubkey())).collect();
    let i = with_remaining(i, &extra);
    if take { relayed(i) } else { i }
}

fn claim(env: &mut Env, m: &Mkt, u: &Keypair) {
    let (usdc, up, down) = atas(env, m, &u.pubkey());
    let i = ix(
        swing::ID,
        swing::accounts::Claim {
            user: u.pubkey(),
            market: m.key,
            balance: balance_pda(m, &u.pubkey()),
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            user_usdc: usdc,
            user_up: up,
            user_down: down,
            token_program: anchor_spl::token::ID,
        },
        swing::instruction::Claim {},
    );
    env.ok(&[i], &[u]);
}

fn record(env: &Env, m: &Mkt) -> swing::accounts::Record {
    swing::accounts::Record { market: m.key, feed: env.feed }
}

/// The keeper (the admin in these tests) records the price to beat with the clock's drift.
fn beat_ix(env: &Env, m: &Mkt, drift_ppm: i32) -> Instruction {
    ix(swing::ID, swing::accounts::RecordBeat { recorder: env.admin.pubkey(), config: config(), market: m.key, feed: env.feed }, swing::instruction::RecordBeat { drift_ppm })
}

fn redeem_all(env: &mut Env, m: &Mkt, u: &Keypair) -> u64 {
    let (usdc, up, down) = atas(env, m, &u.pubkey());
    let before = env.balance(&usdc);
    let (a, b) = (env.balance(&up), env.balance(&down));
    let accs = split_merge(env, m, u);
    env.ok(&[ix(swing::ID, accs, swing::instruction::Redeem { up_amount: a, down_amount: b })], &[u]);
    env.balance(&usdc) - before
}

fn close_ix(env: &Env, m: &Mkt) -> Instruction {
    ix(
        swing::ID,
        swing::accounts::CloseWindow {
            keeper: env.admin.pubkey(),
            config: config(),
            market: m.key,
            book: m.book,
            up_mint: m.up,
            down_mint: m.down,
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            treasury: env.treasury,
            token_program: anchor_spl::token::ID,
        },
        swing::instruction::CloseWindow {},
    )
}

fn fee(shares: u64, cents: u64) -> u64 {
    swing::taker_fee(shares, cents, 500)
}

#[test]
fn swing_window_end_to_end() {
    let mut env = Env::new();
    setup(&mut env);
    let start = T0 + 300;
    let m = create_market(&mut env, start);
    let (alice, bob, carol, dave) = (env.user(100 * USDC), env.user(100 * USDC), env.user(100 * USDC), env.user(100 * USDC));

    // Split: 10 gUSDC into 10 Up + 10 Down.
    let accs = split_merge(&mut env, &m, &alice);
    env.ok(&[ix(swing::ID, accs, swing::instruction::Split { amount: 10 * SHARE })], &[&alice]);
    assert_eq!(env.balance(&m.vault), 10 * USDC);

    // Mint match: Bob bids 40c for Up, Carol buys Down at 60c.
    let i = order(&mut env, &m, &bob, Action::Buy, Outcome::Up, 40, 10, OrderType::Limit, &[]);
    env.ok(&[i], &[&bob]);
    let i = order(&mut env, &m, &carol, Action::Buy, Outcome::Down, 60, 10, OrderType::Limit, &[&bob]);
    env.ok(&[i], &[&carol]);
    let (c_usdc, _, c_down) = atas(&mut env, &m, &carol.pubkey());
    assert_eq!(env.balance(&c_down), 10 * SHARE);
    assert_eq!(fee(10, 40), 120_000, "100 shares at 50c pay $1.25; 10 at 40c pay $0.12");
    assert_eq!(env.balance(&c_usdc), 100 * USDC - 10 * 60 * CENT - 120_000);
    claim(&mut env, &m, &bob);
    let (_, b_up, _) = atas(&mut env, &m, &bob.pubkey());
    assert_eq!(env.balance(&b_up), 10 * SHARE);

    // Normal match on Up: Alice offers 5 Up at 45c, Dave buys at market (refunded down to 45c).
    let i = order(&mut env, &m, &alice, Action::Sell, Outcome::Up, 45, 5, OrderType::Limit, &[]);
    env.ok(&[i], &[&alice]);
    let i = order(&mut env, &m, &dave, Action::Buy, Outcome::Up, 0, 5, OrderType::Market, &[&alice]);
    env.ok(&[i], &[&dave]);
    let (d_usdc, d_up, _) = atas(&mut env, &m, &dave.pubkey());
    assert_eq!(env.balance(&d_up), 5 * SHARE);
    assert_eq!(env.balance(&d_usdc), 100 * USDC - 5 * 45 * CENT - fee(5, 45));

    // Merge match: Alice sells 5 Down at 50c (a bid at 50 on the Up book), Bob sells 5 Up at 50c.
    let i = order(&mut env, &m, &alice, Action::Sell, Outcome::Down, 50, 5, OrderType::Limit, &[]);
    env.ok(&[i], &[&alice]);
    let (b_usdc, _, _) = atas(&mut env, &m, &bob.pubkey());
    let bob_before = env.balance(&b_usdc);
    let i = order(&mut env, &m, &bob, Action::Sell, Outcome::Up, 50, 5, OrderType::ImmediateOrCancel, &[&alice]);
    env.ok(&[i], &[&bob]);
    assert_eq!(env.balance(&b_usdc), bob_before + 5 * 50 * CENT - fee(5, 50));
    assert_eq!(env.balance(&b_up), 5 * SHARE);
    claim(&mut env, &m, &alice);

    // Normal match on Down: Carol offers 2 Down at 55c, Dave buys them.
    let i = order(&mut env, &m, &carol, Action::Sell, Outcome::Down, 55, 2, OrderType::Limit, &[]);
    env.ok(&[i], &[&carol]);
    let i = order(&mut env, &m, &dave, Action::Buy, Outcome::Down, 60, 2, OrderType::ImmediateOrCancel, &[&carol]);
    env.ok(&[i], &[&dave]);
    claim(&mut env, &m, &carol);
    assert_eq!(env.balance(&c_down), 8 * SHARE);

    // A resting order comes back whole on cancel.
    let i = order(&mut env, &m, &carol, Action::Buy, Outcome::Up, 10, 3, OrderType::Limit, &[]);
    env.ok(&[i], &[&carol]);
    let before = env.balance(&c_usdc);
    let (usdc, up, down) = atas(&mut env, &m, &carol.pubkey());
    let cancel = ix(
        swing::ID,
        swing::accounts::Cancel {
            user: carol.pubkey(),
            market: m.key,
            book: m.book,
            vault: m.vault,
            up_escrow: m.up_escrow,
            down_escrow: m.down_escrow,
            user_usdc: usdc,
            user_up: up,
            user_down: down,
            token_program: anchor_spl::token::ID,
        },
        swing::instruction::CancelAll {},
    );
    env.ok(&[cancel], &[&carol]);
    assert_eq!(env.balance(&c_usdc), before + 30 * CENT);

    // Price to beat at the start, final at the end. Within 0.05 of it: a tie, 50¢ a share each side.
    env.set_time(start + 3);
    env.publish(520_000, start + 3);
    env.ok(&[beat_ix(&env, &m, 0)], &[]);
    let early = ix(swing::ID, record(&env, &m), swing::instruction::Resolve {});
    assert!(env.fail(&[early], &[]).contains("TooEarly"));
    env.set_time(start + 302);
    env.publish(520_400, start + 302);
    env.ok(&[ix(swing::ID, record(&env, &m), swing::instruction::Resolve {})], &[]);
    let mk: swing::SwingMarket = env.get(&m.key);
    assert_eq!((mk.beat_ppm, mk.final_ppm, mk.status), (520_000, 520_400, swing::STATUS_HALF));

    // The window can't be closed while anyone still holds shares.
    assert!(env.fail(&[close_ix(&env, &m)], &[]).contains("StillHeld"));

    // Everyone redeems: each share pays 50¢ either side, and the vault ends empty.
    let paid: u64 = [&alice, &bob, &carol, &dave].iter().map(|u| redeem_all(&mut env, &m, u)).sum();
    assert_eq!(paid, 15 * USDC, "15 pairs outstanding: 20 minted, 5 merged");
    assert_eq!(env.balance(&m.vault), 0);
    assert_eq!(env.balance(&env.treasury.clone()), fee(10, 40) + fee(5, 45) + fee(5, 50) + fee(2, 45));

    // Then the keeper closes it: market, book, vault and escrows are gone and their rent is back.
    let keeper_before = env.svm.get_balance(&env.admin.pubkey()).unwrap();
    env.ok(&[close_ix(&env, &m)], &[]);
    for k in [m.key, m.book, m.vault, m.up_escrow, m.down_escrow] {
        assert!(env.svm.get_account(&k).map_or(true, |a| a.lamports == 0), "{k} still open");
    }
    assert!(env.svm.get_balance(&env.admin.pubkey()).unwrap() > keeper_before + 20_000_000, "the book's rent comes back");
}

#[test]
fn swing_down_and_fifty_fifty() {
    let mut env = Env::new();
    setup(&mut env);
    let user = env.user(100 * USDC);

    // A window where the price falls resolves Down.
    let start = T0 + 300;
    let m = create_market(&mut env, start);
    let accs = split_merge(&mut env, &m, &user);
    env.ok(&[ix(swing::ID, accs, swing::instruction::Split { amount: 4 * SHARE })], &[&user]);
    env.set_time(start + 1);
    env.publish(600_000, start + 1);
    env.ok(&[beat_ix(&env, &m, 0)], &[]);
    env.set_time(start + 301);
    env.publish(599_000, start + 301);
    env.ok(&[ix(swing::ID, record(&env, &m), swing::instruction::Resolve {})], &[]);
    assert_eq!(env.get::<swing::SwingMarket>(&m.key).status, swing::STATUS_DOWN);
    assert_eq!(redeem_all(&mut env, &m, &user), 4 * USDC);

    // A window with no Live price within 60 s of its start (a goal halted the Feed) is 50/50.
    let start2 = start + 600;
    let m2 = create_market(&mut env, start2);
    let accs = split_merge(&mut env, &m2, &user);
    env.ok(&[ix(swing::ID, accs, swing::instruction::Split { amount: 4 * SHARE })], &[&user]);
    env.set_time(start2 - 5);
    env.play(feed::PLAY_HOME_SCORED, 7, 0, 1, start2 - 5);
    let no_beat = beat_ix(&env, &m2, 0);
    env.set_time(start2 + 30);
    assert!(env.fail(&[no_beat], &[]).contains("NoSample"));
    env.set_time(start2 + 90);
    env.publish(700_000, start2 + 90);
    env.ok(&[ix(swing::ID, record(&env, &m2), swing::instruction::ResolveInvalid {})], &[]);
    assert_eq!(env.get::<swing::SwingMarket>(&m2.key).status, swing::STATUS_HALF);
    // Up and Down each redeem for 50c.
    let (_, up, _) = atas(&mut env, &m2, &user.pubkey());
    let accs = split_merge(&mut env, &m2, &user);
    let (usdc, _, _) = atas(&mut env, &m2, &user.pubkey());
    let before = env.balance(&usdc);
    env.ok(&[ix(swing::ID, accs, swing::instruction::Redeem { up_amount: env.balance(&up), down_amount: 0 })], &[&user]);
    assert_eq!(env.balance(&usdc) - before, 2 * USDC);
}

#[test]
fn swing_tie_band() {
    let mut env = Env::new();
    setup(&mut env);
    // (final minus the price to beat, status): under 500 ppm either way is a tie.
    for (k, (moved, want)) in [(499i64, swing::STATUS_HALF), (-499, swing::STATUS_HALF), (500, swing::STATUS_UP), (-500, swing::STATUS_DOWN)].into_iter().enumerate() {
        let start = T0 + 600 * (k as i64 + 1);
        let m = create_market(&mut env, start);
        env.set_time(start + 1);
        env.publish(500_000, start + 1);
        env.ok(&[beat_ix(&env, &m, 0)], &[]);
        env.set_time(start + 301);
        env.publish((500_000 + moved) as u32, start + 301);
        env.ok(&[ix(swing::ID, record(&env, &m), swing::instruction::Resolve {})], &[]);
        assert_eq!(env.get::<swing::SwingMarket>(&m.key).status, want, "moved {moved}");
    }
}

#[test]
fn swing_clock_drift() {
    let mut env = Env::new();
    setup(&mut env);
    let stranger = env.user(0);

    // The price to beat is the start plus the clock's drift. Only the keeper or the oracle
    // records it, the drift is capped at 5 on the 0 to 100 line, and it has to be in time.
    let start = T0 + 600;
    let m = create_market(&mut env, start);
    env.set_time(start + 2);
    env.publish(800_000, start + 2);
    let by_stranger = ix(swing::ID, swing::accounts::RecordBeat { recorder: stranger.pubkey(), config: config(), market: m.key, feed: env.feed }, swing::instruction::RecordBeat { drift_ppm: 0 });
    assert!(env.fail(&[by_stranger], &[&stranger]).contains("NotRecorder"));
    assert!(env.fail(&[beat_ix(&env, &m, 50_001)], &[]).contains("BadParams"));
    let by_oracle = ix(swing::ID, swing::accounts::RecordBeat { recorder: env.oracle.pubkey(), config: config(), market: m.key, feed: env.feed }, swing::instruction::RecordBeat { drift_ppm: 17_000 });
    let oracle = env.oracle.insecure_clone();
    env.ok(&[by_oracle], &[&oracle]);
    let mk: swing::SwingMarket = env.get(&m.key);
    assert_eq!((mk.beat_ppm, mk.drift_ppm), (817_000, 17_000));
    assert!(env.fail(&[beat_ix(&env, &m, 0)], &[]).contains("AlreadyRecorded"));

    // The line rose 1.5 but the clock gave 1.7: the leader didn't beat the clock, so Down.
    env.set_time(start + 301);
    env.publish(815_000, start + 301);
    env.ok(&[ix(swing::ID, record(&env, &m), swing::instruction::Resolve {})], &[]);
    assert_eq!(env.get::<swing::SwingMarket>(&m.key).status, swing::STATUS_DOWN);

    // A negative drift (the line falls toward a draw) can make a small fall a win for Up.
    let start2 = start + 600;
    let m2 = create_market(&mut env, start2);
    env.set_time(start2 + 2);
    env.publish(550_000, start2 + 2);
    env.ok(&[beat_ix(&env, &m2, -2_000)], &[]);
    env.set_time(start2 + 301);
    env.publish(549_000, start2 + 301);
    env.ok(&[ix(swing::ID, record(&env, &m2), swing::instruction::Resolve {})], &[]);
    assert_eq!(env.get::<swing::SwingMarket>(&m2.key).status, swing::STATUS_UP);

    // Not recorded within 90 s of the start: too late to record, and the window is 50/50.
    let start3 = start2 + 600;
    let m3 = create_market(&mut env, start3);
    env.set_time(start3 + 2);
    env.publish(600_000, start3 + 2);
    env.set_time(start3 + 91);
    env.publish(600_000, start3 + 91);
    assert!(env.fail(&[beat_ix(&env, &m3, 0)], &[]).contains("RecordTooLate"));
    env.ok(&[ix(swing::ID, record(&env, &m3), swing::instruction::ResolveInvalid {})], &[]);
    assert_eq!(env.get::<swing::SwingMarket>(&m3.key).status, swing::STATUS_HALF);
}
