mod common;

use common::*;
use solana_sdk::signature::{Keypair, Signer};

fn faucet_ix(env: &Env, user: &Keypair, payer: &Keypair, to: solana_sdk::pubkey::Pubkey) -> solana_sdk::instruction::Instruction {
    ix(
        gusdc::ID,
        gusdc::accounts::Faucet {
            user: user.pubkey(),
            payer: payer.pubkey(),
            config: pda(&[b"config"], &gusdc::ID),
            mint: env.mint,
            to,
            claim: pda(&[b"claim", user.pubkey().as_ref()], &gusdc::ID),
            token_program: anchor_spl::token::ID,
            associated_token_program: anchor_spl::associated_token::ID,
            system_program: solana_sdk::system_program::ID,
        },
        gusdc::instruction::Faucet {},
    )
}

#[test]
fn gusdc_admin_mints_anything_and_faucet_is_daily() {
    let mut env = Env::new();
    let whale = env.user(0);
    let ata = env.ata(&whale.pubkey());
    env.mint_to(&ata, 50_000_000 * USDC);
    assert_eq!(env.balance(&ata), 50_000_000 * USDC);

    // Only the admin mints.
    let i = ix(
        gusdc::ID,
        gusdc::accounts::AdminMint {
            admin: whale.pubkey(),
            config: pda(&[b"config"], &gusdc::ID),
            mint: env.mint,
            to: ata,
            token_program: anchor_spl::token::ID,
        },
        gusdc::instruction::MintTo { amount: 1 },
    );
    env.fail(&[i], &[&whale]);

    // Faucet: 100 a day. A fee payer (Kora's role) pays the fees and the rent of the fan's token
    // account, which the faucet makes: the fan holds no SOL at all.
    let fan = Keypair::new();
    let relayer = env.user(0);
    let fan_ata = anchor_spl::associated_token::get_associated_token_address(&fan.pubkey(), &env.mint);
    let i = faucet_ix(&env, &fan, &relayer, fan_ata);
    env.ok(&[i.clone()], &[&relayer, &fan]);
    assert_eq!(env.balance(&fan_ata), 100 * USDC);
    let logs = env.fail(&[i.clone()], &[&relayer, &fan]);
    assert!(logs.contains("AlreadyClaimedToday"), "{logs}");
    env.set_time(T0 + 86_400);
    env.ok(&[i], &[&relayer, &fan]);
    assert_eq!(env.balance(&fan_ata), 200 * USDC);
}

#[test]
fn feed_publish_play_finalize() {
    let mut env = Env::new();
    let f = env.feed_state();
    assert_eq!((f.price_ppm, f.status, f.seq, f.game_id_str()), (500_000, feed::STATUS_LIVE, 1, GAME.to_string()));

    // Time only moves forward, and not more than 5 s ahead.
    let o = env.oracle.insecure_clone();
    let i = env.publish_ix(510_000, T0);
    assert!(env.fail(&[i], &[&o]).contains("BadTimestamp"));
    let i = env.publish_ix(510_000, T0 + 6);
    assert!(env.fail(&[i], &[&o]).contains("BadTimestamp"));

    // The program takes the median of fresh readings, and needs two fresh order books.
    let r = |venue, price_ppm, read_ts| feed::Reading { venue, price_ppm, read_ts };
    let (w, pm, k) = (feed::VENUE_WORLD, feed::VENUE_POLYMARKET, feed::VENUE_KALSHI);
    let i = env.readings_ix(vec![r(pm, 510_000, T0 + 1), r(w, 520_000, T0 + 1)], 510_000, T0 + 1);
    assert!(env.fail(&[i], &[&o]).contains("TooFewVenues"));
    // A Kalshi price read 21 s ago is stale, so that's one order book too.
    env.set_time(T0 + 25);
    let i = env.readings_ix(vec![r(pm, 510_000, T0 + 25), r(k, 515_000, T0 + 4), r(w, 520_000, T0 + 25)], 510_000, T0 + 25);
    assert!(env.fail(&[i], &[&o]).contains("TooFewVenues"));
    // A venue twice is refused.
    let i = env.readings_ix(vec![r(pm, 510_000, T0 + 25), r(pm, 515_000, T0 + 25)], 510_000, T0 + 25);
    assert!(env.fail(&[i], &[&o]).contains("BadVenue"));
    // A TWAP far from the last minute's prices is refused.
    let i = env.readings_ix(vec![r(pm, 510_000, T0 + 25), r(k, 514_000, T0 + 25)], 600_000, T0 + 25);
    assert!(env.fail(&[i], &[&o]).contains("BadTwap"));
    // Three fresh: the middle one. A World trade 61 s old drops out, leaving the mean of two books.
    let i = env.readings_ix(vec![r(pm, 510_000, T0 + 25), r(k, 514_000, T0 + 20), r(w, 560_000, T0 + 24)], 510_000, T0 + 25);
    env.ok(&[i], &[&o]);
    let f = env.feed_state();
    assert_eq!((f.price_ppm, f.spread_ppm, f.venues), (514_000, 50_000, 0b111));
    env.set_time(T0 + 90);
    let i = env.readings_ix(vec![r(pm, 510_000, T0 + 90), r(k, 514_000, T0 + 89), r(w, 560_000, T0 + 29)], 512_000, T0 + 90);
    env.ok(&[i], &[&o]);
    let f = env.feed_state();
    assert_eq!((f.price_ppm, f.spread_ppm, f.venues), (512_000, 4_000, 0b110));

    // Only the oracle publishes.
    let stranger = env.user(0);
    let mut i = env.publish_ix(510_000, T0 + 91);
    i.accounts[0].pubkey = stranger.pubkey();
    env.fail(&[i], &[&stranger]);

    // A home score halts the Feed; the score only goes up on the side that scored.
    env.play(feed::PLAY_HOME_SCORED, 7, 0, 1, T0 + 92);
    let f = env.feed_state();
    assert_eq!((f.status, f.play_seq, f.score_home, f.last_play), (feed::STATUS_HALTED, 1, 7, 1));
    let i = anchor_lang::InstructionData::data(&feed::instruction::Play { kind: 2, score_home: 8, score_away: 3, period: 1, ts: T0 + 93 });
    let mut bad = env.publish_ix(0, 0);
    bad.data = i;
    assert!(env.fail(&[bad], &[&o]).contains("BadScore"));

    // Publishing resumes Live.
    env.set_time(T0 + 100);
    env.publish(700_000, T0 + 100);
    assert_eq!(env.feed_state().status, feed::STATUS_LIVE);

    // The history ring wraps and stays oldest-first.
    for k in 0..70 {
        env.set_time(T0 + 110 + k * 3);
        env.publish(700_000 + k as u32, T0 + 110 + k * 3);
    }
    let f = env.feed_state();
    let s: Vec<_> = f.samples().collect();
    assert_eq!(s.len(), feed::HISTORY);
    assert!(s.windows(2).all(|w| w[0].publish_ts < w[1].publish_ts));
    assert_eq!(s.last().unwrap().price_ppm, 700_069);

    // Final can't be undone.
    env.finalize(1_000_000);
    assert_eq!(env.feed_state().status, feed::STATUS_FINAL);
    env.set_time(T0 + 1_000);
    let i = env.publish_ix(500_000, T0 + 1_000);
    assert!(env.fail(&[i], &[&o]).contains("Final"));
}

#[test]
fn feed_share_settles_at_half_on_a_draw() {
    let mut env = Env::new();
    let o = env.oracle.insecure_clone();
    let game = "epl-2026-12-06-che-liv";

    // A result settles at 0 or 100% only, the draw included.
    env.feed = env.create_feed(game, 2);
    let i = env.finalize_ix(500_000);
    assert!(env.fail(&[i], &[&o]).contains("BadPrice"));

    // The share (outcome 3) also settles at 50% on a draw, and at nothing else in between.
    env.feed = env.create_feed(game, feed::OUTCOME_SHARE);
    assert_eq!(env.feed_state().outcome, feed::OUTCOME_SHARE);
    let i = env.finalize_ix(400_000);
    assert!(env.fail(&[i], &[&o]).contains("BadPrice"));
    env.finalize(500_000);
    let f = env.feed_state();
    assert_eq!((f.status, f.final_ppm, f.price_ppm, f.twap_ppm), (feed::STATUS_FINAL, 500_000, 500_000, 500_000));

    // There is no outcome after the share.
    let (_, i) = env.create_feed_ix(game, 4);
    let admin = env.admin.insecure_clone();
    assert!(env.fail(&[i], &[&admin]).contains("BadOutcome"));
}
