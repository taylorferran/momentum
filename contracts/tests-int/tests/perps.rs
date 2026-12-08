mod common;

use common::*;
use perps::{ConditionalArgs, OrderSide, OrderType, PlaceOrderArgs, RegionArgs, SelfTradeMode, Trigger};
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};

struct P {
    market: Pubkey,
    book: Pubkey,
    splines: Pubkey,
}

fn cfg() -> Pubkey {
    pda(&[b"config"], &perps::ID)
}
fn vault() -> Pubkey {
    pda(&[b"vault"], &perps::ID)
}
fn trader_pda(owner: &Pubkey, portfolio: u8, sub: u8) -> Pubkey {
    pda(&[b"trader", owner.as_ref(), &[portfolio], &[sub]], &perps::ID)
}
fn backstop(env: &Env) -> Pubkey {
    trader_pda(&env.admin.pubkey(), 9, 0)
}

fn setup(env: &mut Env) -> P {
    let a = env.admin.pubkey();
    let bs = backstop(env);
    env.ok(
        &[ix(
            perps::ID,
            perps::accounts::InitConfig {
                admin: a,
                config: cfg(),
                mint: env.mint,
                treasury: env.treasury,
                vault: vault(),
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
    let market = pda(&[b"market", env.feed.as_ref()], &perps::ID);
    let p = P { market, book: env.raw_account(&perps::ID, perps::BOOK_LEN), splines: pda(&[b"splines", market.as_ref()], &perps::ID) };
    env.ok(
        &[ix(
            perps::ID,
            perps::accounts::AddMarket {
                admin: a,
                config: cfg(),
                feed: env.feed,
                market,
                splines: p.splines,
                book: p.book,
                system_program: system_program::ID,
            },
            perps::instruction::AddMarket { params: None },
        )],
        &[],
    );
    p
}

/// A funded wallet with a trader account holding `deposit` gUSDC.
fn trader(env: &mut Env, deposit: u64, portfolio: u8, sub: u8) -> (Keypair, Pubkey) {
    let kp = env.user(deposit + 10 * USDC);
    let t = add_trader(env, &kp, portfolio, sub);
    if deposit > 0 {
        let usdc = env.ata(&kp.pubkey());
        env.ok(
            &[ix(
                perps::ID,
                perps::accounts::Funds {
                    authority: kp.pubkey(),
                    config: cfg(),
                    trader: t,
                    vault: vault(),
                    user_usdc: usdc,
                    token_program: anchor_spl::token::ID,
                },
                perps::instruction::Deposit { amount: deposit },
            )],
            &[&kp],
        );
    }
    (kp, t)
}

fn add_trader(env: &mut Env, kp: &Keypair, portfolio: u8, sub: u8) -> Pubkey {
    let t = trader_pda(&kp.pubkey(), portfolio, sub);
    env.ok(
        &[ix(
            perps::ID,
            perps::accounts::CreateTrader { authority: kp.pubkey(), payer: kp.pubkey(), trader: t, system_program: system_program::ID },
            perps::instruction::CreateTrader { portfolio, subaccount: sub },
        )],
        &[kp],
    );
    t
}

fn trade(env: &Env, p: &P, signer: &Keypair, t: Pubkey) -> perps::accounts::Trade {
    perps::accounts::Trade {
        signer: signer.pubkey(),
        config: cfg(),
        market: p.market,
        feed: env.feed,
        book: p.book,
        splines: p.splines,
        trader: t,
    }
}

fn crank(env: &Env, p: &P, t: Pubkey) -> perps::accounts::Crank {
    perps::accounts::Crank {
        caller: env.admin.pubkey(),
        config: cfg(),
        market: p.market,
        feed: env.feed,
        book: p.book,
        splines: p.splines,
        trader: t,
    }
}

#[allow(clippy::too_many_arguments)]
fn order(env: &Env, p: &P, kp: &Keypair, t: Pubkey, side: OrderSide, price: u32, lots: u64, kind: OrderType, reduce_only: bool, makers: &[Pubkey]) -> Instruction {
    let args = PlaceOrderArgs {
        side,
        price_ticks: price,
        lots,
        kind,
        reduce_only,
        min_fill_lots: 0,
        last_valid_slot: 0,
        match_limit: 0,
        self_trade: SelfTradeMode::CancelProvide,
    };
    let i = with_remaining(ix(perps::ID, trade(env, p, kp, t), perps::instruction::PlaceOrder { args }), makers);
    // Anything that can take goes through the relay; resting post-only quotes don't.
    if kind == OrderType::PostOnly { i } else { relayed(i) }
}

/// The house: a spline (no quotes of its own here) that arms play triggers at `home` and `away`
/// micro-USDC per contract per minute.
fn house(env: &mut Env, p: &P, home: u16, away: u16) -> (Keypair, Pubkey) {
    let (kp, t) = trader(env, 1_000 * USDC, 1, 0);
    let accs = || perps::accounts::SplineOwner { authority: kp.pubkey(), market: p.market, book: p.book, splines: p.splines, trader: t };
    let reg = ix(perps::ID, accs(), perps::instruction::RegisterSpline { max_long_lots: 1_000_000, max_short_lots: 1_000_000, leverage_decrease_bps: 0 });
    let rates = ix(perps::ID, accs(), perps::instruction::SetTriggerRates { home, away });
    env.ok(&[reg, rates], &[&kp]);
    (kp, t)
}

/// Arm a play trigger, paying the house `ht` its premium.
fn arm(env: &Env, p: &P, kp: &Keypair, t: Pubkey, args: ConditionalArgs, ht: Pubkey) -> Instruction {
    with_remaining(ix(perps::ID, trade(env, p, kp, t), perps::instruction::PlaceConditional { args }), &[ht])
}

/// A play trigger's premium: rate x contracts x 15 minutes.
fn premium(rate: u64, lots: u64) -> i64 {
    (rate * lots * 15 / 100) as i64
}

fn quote(env: &mut Env, p: &P, kp: &Keypair, t: Pubkey, bid: u32, ask: u32, lots: u64) {
    let cancel = ix(perps::ID, trade(env, p, kp, t), perps::instruction::CancelAll {});
    let b = order(env, p, kp, t, OrderSide::Buy, bid, lots, OrderType::PostOnly, false, &[]);
    let a = order(env, p, kp, t, OrderSide::Sell, ask, lots, OrderType::PostOnly, false, &[]);
    env.ok(&[cancel, b, a], &[kp]);
}

fn tr(env: &Env, t: &Pubkey) -> perps::Trader {
    env.get(t)
}

fn pos(env: &Env, t: &Pubkey, p: &P) -> perps::Position {
    let s = tr(env, t);
    s.positions.iter().find(|x| x.market == p.market).copied().unwrap_or_default()
}

fn market(env: &Env, p: &P) -> perps::PerpMarket {
    env.get(&p.market)
}

fn settle_position(env: &mut Env, p: &P, t: Pubkey) {
    let i = ix(
        perps::ID,
        perps::accounts::SettlePosition { config: cfg(), market: p.market, trader: t, backstop: backstop(env) },
        perps::instruction::SettlePosition {},
    );
    env.ok(&[i], &[]);
}

fn liquidate_ix(env: &mut Env, p: &P, t: Pubkey, lots: u64, makers: &[Pubkey]) -> Instruction {
    let a = env.admin.pubkey();
    let caller_usdc = env.ata(&a);
    with_remaining(
        ix(
            perps::ID,
            perps::accounts::Liquidate {
                caller: a,
                config: cfg(),
                market: p.market,
                feed: env.feed,
                book: p.book,
                splines: p.splines,
                trader: t,
                backstop: backstop(env),
                vault: vault(),
                caller_usdc,
                token_program: anchor_spl::token::ID,
            },
            perps::instruction::Liquidate { lots },
        ),
        makers,
    )
}

#[test]
fn trade_funding_and_settlement_at_full_time() {
    let mut env = Env::new();
    let p = setup(&mut env);
    let (mm, mmt) = trader(&mut env, 10_000 * USDC, 0, 0);
    let (alice, at) = trader(&mut env, 100 * USDC, 0, 0);
    quote(&mut env, &p, &mm, mmt, 490, 510, 20_000);

    // Alice buys 100 contracts at 51c: fills at the resting price, taker 3.5 bps, maker 0.5 bps.
    let i = order(&env, &p, &alice, at, OrderSide::Buy, 520, 10_000, OrderType::Limit, false, &[mmt]);
    env.ok(&[i], &[&alice]);
    let a = pos(&env, &at, &p);
    assert_eq!((a.lots, a.quote), (10_000, 51 * USDC as i64));
    assert_eq!(tr(&env, &at).collateral, (100 * USDC - 17_850) as i64);
    let m = pos(&env, &mmt, &p);
    assert_eq!((m.lots, m.ask_lots, m.bid_lots), (-10_000, 10_000, 20_000));
    assert_eq!(market(&env, &p).fees_accrued, 17_850 + 2_550);
    assert_eq!(market(&env, &p).open_positions, 2);

    // A limit outside index +/- 20c is refused.
    let far = order(&env, &p, &alice, at, OrderSide::Buy, 750, 100, OrderType::Limit, false, &[]);
    assert!(env.fail(&[far], &[&alice]).contains("OutsideBand"));

    // Funding: premium sampled each minute, paid each hour. Mark = index here, so F = I = 0.01%/8h.
    for k in 1..=60 {
        env.set_time(T0 + 60 * k);
        let f = perps::accounts::Funding { market: p.market, feed: env.feed, book: p.book };
        let i = ix(perps::ID, f, perps::instruction::CrankFunding {});
        env.ok(&[i], &[]);
    }
    let mk = market(&env, &p);
    assert_eq!((mk.mark_ppm, mk.last_hourly_rate_ppm), (500_000, 12));
    assert_eq!(mk.cum_funding, 500_000 * 12);

    // Full time: home wins, the long's contracts settle at $1.
    env.finalize(1_000_000);
    let s = perps::accounts::SettleMarket { market: p.market, feed: env.feed, book: p.book, splines: p.splines };
    env.ok(&[ix(perps::ID, s, perps::instruction::SettleMarket {})], &[]);
    settle_position(&mut env, &p, at);
    settle_position(&mut env, &p, mmt);
    let funding = 10_000i64 * 6_000_000 / 100_000_000;
    assert_eq!(tr(&env, &at).collateral, (100 * USDC - 17_850 + 49 * USDC) as i64 - funding);
    assert_eq!(tr(&env, &mmt).collateral, (10_000 * USDC - 2_550 - 49 * USDC) as i64 + funding);
    assert_eq!(market(&env, &p).status, perps::STATUS_SETTLED);

    // Withdraw everything.
    let amount = tr(&env, &at).collateral as u64;
    let usdc = env.ata(&alice.pubkey());
    let w = ix(
        perps::ID,
        perps::accounts::Funds { authority: alice.pubkey(), config: cfg(), trader: at, vault: vault(), user_usdc: usdc, token_program: anchor_spl::token::ID },
        perps::instruction::Withdraw { amount },
    );
    env.ok(&[w], &[&alice]);
    assert_eq!(env.balance(&usdc), 10 * USDC + amount);
}

#[test]
fn no_liquidation_while_halted_then_liquidated_on_first_live_price() {
    let mut env = Env::new();
    let p = setup(&mut env);
    let (mm, mmt) = trader(&mut env, 10_000 * USDC, 0, 0);
    let (alice, at) = trader(&mut env, 12 * USDC, 0, 0);
    quote(&mut env, &p, &mm, mmt, 490, 510, 20_000);
    let i = order(&env, &p, &alice, at, OrderSide::Buy, 510, 10_000, OrderType::ImmediateOrCancel, false, &[mmt]);
    env.ok(&[i], &[&alice]);

    // Too much for 12 gUSDC: a second 100 contracts is refused.
    let more = order(&env, &p, &alice, at, OrderSide::Buy, 510, 10_000, OrderType::ImmediateOrCancel, false, &[mmt]);
    assert!(env.fail(&[more], &[&alice]).contains("InsufficientMargin"));

    // The away side scores: the Feed halts. Only reduce-only orders, and no liquidation.
    env.set_time(T0 + 30);
    env.play(feed::PLAY_AWAY_SCORED, 0, 7, 1, T0 + 30);
    let open = order(&env, &p, &alice, at, OrderSide::Buy, 510, 100, OrderType::ImmediateOrCancel, false, &[mmt]);
    assert!(env.fail(&[open], &[&alice]).contains("Halted"));
    let liq = liquidate_ix(&mut env, &p, at, 10_000, &[mmt]);
    assert!(env.fail(&[liq], &[]).contains("Halted"));

    // The venues settle at 30c. The house requotes, and the first Live price allows liquidation.
    env.set_time(T0 + 45);
    env.publish(300_000, T0 + 45);
    quote(&mut env, &p, &mm, mmt, 295, 305, 100_000);
    let liq = liquidate_ix(&mut env, &p, at, 10_000, &[mmt]);
    env.ok(&[liq], &[]);
    let a = pos(&env, &at, &p);
    assert_eq!(a.lots, 0);
    // 1% of the closed notional, half to the caller and half to the backstop.
    let closed = 10_000u64 * 295_000 / 100;
    let liq_fee = closed / 100;
    let bs: perps::Trader = env.get(&backstop(&env));
    assert_eq!(bs.collateral as u64, liq_fee - liq_fee / 2);
    assert!(tr(&env, &at).collateral < 0, "the goal took it below zero; the backstop absorbs that at settlement");
}

#[test]
fn on_a_play_fires_at_the_goal_before_the_venues_reprice() {
    let mut env = Env::new();
    let p = setup(&mut env);
    let (mm, mmt) = trader(&mut env, 10_000 * USDC, 0, 0);
    let (_h, ht) = house(&mut env, &p, 1_000, 2_000);
    let (alice, at) = trader(&mut env, 100 * USDC, 0, 0);
    quote(&mut env, &p, &mm, mmt, 490, 510, 20_000);
    let i = order(&env, &p, &alice, at, OrderSide::Buy, 510, 10_000, OrderType::ImmediateOrCancel, false, &[mmt]);
    env.ok(&[i], &[&alice]);

    // "Close my long if the home side scores", and "if the away side scores next" (to be cancelled).
    // Each covers the 100 contracts held now, and costs its premium to the house up front.
    let place = |env: &Env, trigger| {
        let args = ConditionalArgs { trigger, side: OrderSide::Sell, lots: 0, slippage_ppm: 0, reduce_only: true };
        arm(env, &p, &alice, at, args, ht)
    };
    let a = place(&env, Trigger::HomeScores);
    let b = place(&env, Trigger::NextScoreBy { away: true });
    env.ok(&[a, b], &[&alice]);
    let fire = |env: &Env, id: u32| with_remaining(ix(perps::ID, crank(env, &p, at), perps::instruction::TriggerConditional { id }), &[mmt]);

    // Bob: "if the home side scores, go long 50" (opens a position).
    let (bob, bt) = trader(&mut env, 100 * USDC, 0, 0);
    let open = ConditionalArgs { trigger: Trigger::HomeScores, side: OrderSide::Buy, lots: 5_000, slippage_ppm: 0, reduce_only: false };
    env.ok(&[arm(&env, &p, &bob, bt, open, ht)], &[&bob]);
    let paid = premium(1_000, 10_000) + premium(2_000, 10_000) + premium(1_000, 5_000);
    assert_eq!(tr(&env, &ht).collateral, 1_000 * USDC as i64 + paid);
    assert_eq!(tr(&env, &bt).collateral, 100 * USDC as i64 - premium(1_000, 5_000));
    let fire_bob = |env: &Env| with_remaining(ix(perps::ID, crank(env, &p, bt), perps::instruction::TriggerConditional { id: 0 }), &[mmt]);

    let early = fire(&env, 0);
    assert!(env.fail(&[early], &[]).contains("NotTriggered"));
    assert!(env.fail(&[fire_bob(&env)], &[]).contains("NotTriggered"));

    // The goal lands and both fire in the same transaction, while the Feed is halted and before
    // anyone requotes: against the book as it stood (49c bid, 51c ask).
    env.set_time(T0 + 30);
    let play = ix(feed::ID, feed::accounts::Oracle { oracle: env.oracle.pubkey(), config: pda(&[b"config"], &feed::ID), feed: env.feed },
        feed::instruction::Play { kind: feed::PLAY_HOME_SCORED, score_home: 7, score_away: 0, period: 1, ts: T0 + 30 });
    let o = env.oracle.insecure_clone();
    let (go, go_bob) = (fire(&env, 0), fire_bob(&env));
    env.ok(&[play, go, go_bob], &[&o]);
    assert!(env.feed_state().status == feed::STATUS_HALTED);
    assert_eq!(pos(&env, &at, &p).lots, 0);
    // Alice sold her 100 contracts at 49c after buying at 51c.
    assert_eq!(tr(&env, &at).collateral, (100 * USDC - 2_000_000 - 17_850 - 17_150) as i64 - premium(1_000, 10_000) - premium(2_000, 10_000));
    // Bob is long 50 at 51c, the price before the goal.
    assert_eq!(pos(&env, &bt, &p).lots, 5_000);

    // A plain order still can't open while the goal guard holds.
    let plain = order(&env, &p, &bob, bt, OrderSide::Buy, 510, 100, OrderType::ImmediateOrCancel, false, &[mmt]);
    assert!(env.fail(&[plain], &[&bob]).contains("Halted"));

    // The other side didn't score next: that order is cancelled, not fired.
    let next = fire(&env, 1);
    env.ok(&[next], &[]);
    assert!(tr(&env, &at).conditionals.iter().all(|c| !c.active));
}

#[test]
fn covered_lock_profit_rides_to_99c_without_liquidation() {
    let mut env = Env::new();
    let p = setup(&mut env);
    env.set_time(T0 + 3);
    env.publish(700_000, T0 + 3);
    let (mm, mmt) = trader(&mut env, 10_000 * USDC, 0, 0);
    quote(&mut env, &p, &mm, mmt, 700, 710, 50_000);

    // Lock profit on 70 Bills Yes held elsewhere: short 70 contracts at 70c in a fresh isolated account.
    let (alice, cross) = trader(&mut env, 30 * USDC, 0, 0);
    let iso = add_trader(&mut env, &alice, 0, 1);
    let fund = ix(
        perps::ID,
        perps::accounts::FundIsolated { authority: alice.pubkey(), config: cfg(), cross, isolated: iso },
        perps::instruction::FundIsolated { amount: 22 * USDC },
    );
    env.ok(&[fund], &[&alice]);
    let i = order(&env, &p, &alice, iso, OrderSide::Sell, 700, 7_000, OrderType::ImmediateOrCancel, false, &[mmt]);
    env.ok(&[i], &[&alice]);
    let mc = ix(perps::ID, perps::accounts::MarkCovered { market: p.market, trader: iso }, perps::instruction::MarkCovered {});
    env.ok(&[mc], &[]);
    assert!(tr(&env, &iso).covered);

    // The price runs to 99c. Underwater on margin, but covered: never liquidated.
    env.set_time(T0 + 10);
    env.publish(990_000, T0 + 10);
    quote(&mut env, &p, &mm, mmt, 980, 995, 50_000);
    let liq = liquidate_ix(&mut env, &p, iso, 7_000, &[mmt]);
    assert!(env.fail(&[liq], &[]).contains("Covered"));

    // Full time, the hedged side wins: the short pays $21 and the account stays solvent.
    env.finalize(1_000_000);
    let s = perps::accounts::SettleMarket { market: p.market, feed: env.feed, book: p.book, splines: p.splines };
    env.ok(&[ix(perps::ID, s, perps::instruction::SettleMarket {})], &[]);
    settle_position(&mut env, &p, iso);
    assert_eq!(tr(&env, &iso).collateral, (22 * USDC - 17_150 - 21 * USDC) as i64);
}

#[test]
fn spline_fills_before_fifo_at_the_same_price() {
    let mut env = Env::new();
    let p = setup(&mut env);
    let (mm, mmt) = trader(&mut env, 1_000 * USDC, 0, 0);
    let (house, ht) = trader(&mut env, 1_000 * USDC, 1, 0);
    let (alice, at) = trader(&mut env, 1_000 * USDC, 0, 0);

    let accs = |_: &Env| perps::accounts::SplineOwner {
        authority: house.pubkey(),
        market: p.market,
        book: p.book,
        splines: p.splines,
        trader: ht,
    };
    let reg = ix(perps::ID, accs(&env), perps::instruction::RegisterSpline { max_long_lots: 1_000_000, max_short_lots: 1_000_000, leverage_decrease_bps: 0 });
    let region = RegionArgs { start: 1, end: 10, density: 100, hidden_take: 0, lifespan_slots: 0 };
    let upd = ix(perps::ID, accs(&env), perps::instruction::UpdateSpline { mid_ticks: 500, bids: vec![region], asks: vec![region] });
    env.ok(&[reg, upd], &[&house]);

    // A FIFO ask at 50.1c alongside the spline's 100 lots there.
    let i = order(&env, &p, &mm, mmt, OrderSide::Sell, 501, 50, OrderType::Limit, false, &[]);
    env.ok(&[i], &[&mm]);
    // An account with a spline can't place book orders.
    let no = order(&env, &p, &house, ht, OrderSide::Sell, 501, 50, OrderType::Limit, false, &[]);
    assert!(env.fail(&[no], &[&house]).contains("SplineAccount"));

    let i = order(&env, &p, &alice, at, OrderSide::Buy, 502, 250, OrderType::ImmediateOrCancel, false, &[mmt, ht]);
    env.ok(&[i], &[&alice]);
    // 100 from the spline at 501, then 50 FIFO at 501, then 100 from the spline at 502.
    assert_eq!(pos(&env, &at, &p).lots, 250);
    assert_eq!(pos(&env, &mmt, &p).lots, -50);
    let h = pos(&env, &ht, &p);
    assert_eq!((h.lots, h.quote), (-200, (100 * 501_000 + 100 * 502_000) / 100));
    assert_eq!(tr(&env, &ht).collateral, 1_000 * USDC as i64, "splines pay no fee");
}

#[test]
fn play_triggers_are_relayed_paid_for_never_armed_while_halted_wait_when_nothing_fills_and_expire() {
    let mut env = Env::new();
    let p = setup(&mut env);
    let (mm, mmt) = trader(&mut env, 10_000 * USDC, 0, 0);
    let (bob, bt) = trader(&mut env, 100 * USDC, 0, 0);
    quote(&mut env, &p, &mm, mmt, 490, 510, 20_000);

    // A taker order without the relay's signature is refused while the game is live.
    let args = PlaceOrderArgs {
        side: OrderSide::Buy, price_ticks: 510, lots: 100, kind: OrderType::ImmediateOrCancel, reduce_only: false,
        min_fill_lots: 0, last_valid_slot: 0, match_limit: 0, self_trade: SelfTradeMode::CancelProvide,
    };
    let bare = with_remaining(ix(perps::ID, trade(&env, &p, &bob, bt), perps::instruction::PlaceOrder { args }), &[mmt]);
    assert!(env.fail(&[bare], &[&bob]).contains("NotRelayed"));

    // No house arming triggers yet: refused.
    let open = ConditionalArgs { trigger: Trigger::HomeScores, side: OrderSide::Buy, lots: 5_000, slippage_ppm: 0, reduce_only: false };
    let nobody = with_remaining(ix(perps::ID, trade(&env, &p, &bob, bt), perps::instruction::PlaceConditional { args: open }), &[mmt]);
    assert!(env.fail(&[nobody], &[&bob]).contains("NoTriggerQuote"));
    let (_h, ht) = house(&mut env, &p, 1_000, 1_000);

    // Armed while Live. The quotes then go, so when the goal lands there's nothing to fill
    // against: the trigger isn't spent, it waits for the next play.
    env.ok(&[arm(&env, &p, &bob, bt, open, ht)], &[&bob]);
    env.ok(&[ix(perps::ID, trade(&env, &p, &mm, mmt), perps::instruction::CancelAll {})], &[&mm]);
    env.set_time(T0 + 30);
    let play = ix(feed::ID, feed::accounts::Oracle { oracle: env.oracle.pubkey(), config: pda(&[b"config"], &feed::ID), feed: env.feed },
        feed::instruction::Play { kind: feed::PLAY_HOME_SCORED, score_home: 7, score_away: 0, period: 1, ts: T0 + 30 });
    let o = env.oracle.insecure_clone();
    let fire = |env: &Env| with_remaining(ix(perps::ID, crank(env, &p, bt), perps::instruction::TriggerConditional { id: 0 }), &[mmt, ht]);
    let go = fire(&env);
    env.ok(&[play, go], &[&o]);
    assert_eq!(pos(&env, &bt, &p).lots, 0);
    let c = tr(&env, &bt).conditionals[0];
    assert!(c.active && c.play_seq_at == 1 && c.score_home_at == 7, "still armed, for the next play");

    // Nothing can be armed while the Feed is halted: the play may already be known.
    let again = ConditionalArgs { trigger: Trigger::AwayScores, side: OrderSide::Sell, lots: 5_000, slippage_ppm: 0, reduce_only: false };
    assert!(env.fail(&[arm(&env, &p, &bob, bt, again, ht)], &[&bob]).contains("HaltedArm"));

    // Fifteen minutes on, it has expired: the next try cancels it.
    env.set_time(T0 + 30 + perps::ARM_S);
    env.publish(600_000, T0 + 30 + perps::ARM_S);
    let go = fire(&env);
    env.ok(&[go], &[]);
    assert!(!tr(&env, &bt).conditionals[0].active);

    // A Feed nobody has published for a minute is stale: nothing new opens against it.
    env.set_time(T0 + 100 + perps::ARM_S);
    quote(&mut env, &p, &mm, mmt, 590, 610, 20_000);
    let i = order(&env, &p, &bob, bt, OrderSide::Buy, 610, 100, OrderType::ImmediateOrCancel, false, &[mmt]);
    assert!(env.fail(&[i], &[&bob]).contains("StaleFeed"));
}
