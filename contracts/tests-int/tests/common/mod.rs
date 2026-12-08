//! Shared LiteSVM harness: loads the built programs from target/deploy and sets up gUSDC, a Feed
//! and the Swing and Perps configs. Run `scripts/build-test-programs.sh` before
//! `cargo test -p tests-int` (it builds SBPF v2 binaries into target/litesvm).
#![allow(dead_code)]

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{get_associated_token_address, spl_associated_token_account};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_sdk::{
    clock::Clock,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program,
    transaction::Transaction,
};

pub const T0: i64 = 1_800_000_000; // aligned to 300 s
pub const GAME: &str = "nfl-2026-12-06-kc-buf";
pub const USDC: u64 = 1_000_000;

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub oracle: Keypair,
    /// The relay's key (the programs' `RELAYER` under the test-relayer feature).
    pub relayer: Keypair,
    pub mint: Pubkey,
    pub feed: Pubkey,
    pub treasury: Pubkey,
}

pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

pub fn ix(program: Pubkey, accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction { program_id: program, accounts: accounts.to_account_metas(None), data: data.data() }
}

pub fn with_remaining(mut i: Instruction, extra: &[Pubkey]) -> Instruction {
    i.accounts.extend(extra.iter().map(|k| AccountMeta::new(*k, false)));
    i
}

/// The tests' relay key: a fixed seed, the `RELAYER` the test-relayer build names.
pub fn relay_key() -> Keypair {
    solana_sdk::signer::keypair::keypair_from_seed(&[7u8; 32]).unwrap()
}

/// The relay co-signs: its key as a signer among the remaining accounts.
pub fn relayed(mut i: Instruction) -> Instruction {
    i.accounts.push(AccountMeta::new_readonly(relay_key().pubkey(), true));
    i
}

impl Env {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../target/litesvm");
        for (id, name) in [(gusdc::ID, "gusdc"), (feed::ID, "feed"), (swing::ID, "swing"), (perps::ID, "perps")] {
            svm.add_program_from_file(id, format!("{dir}/{name}.so"))
                .unwrap_or_else(|e| panic!("load {name}.so ({e:?}): run scripts/build-test-programs.sh first"));
        }
        let admin = Keypair::new();
        let oracle = Keypair::new();
        let relayer = relay_key();
        assert_eq!(relayer.pubkey(), perps::RELAYER, "build with scripts/build-test-programs.sh (test-relayer)");
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
        svm.airdrop(&oracle.pubkey(), 10_000_000_000).unwrap();
        svm.airdrop(&relayer.pubkey(), 10_000_000_000).unwrap();
        let mut env = Env {
            svm,
            admin,
            oracle,
            relayer,
            mint: pda(&[b"mint"], &gusdc::ID),
            feed: Pubkey::default(),
            treasury: Pubkey::default(),
        };
        env.set_time(T0);

        // gUSDC
        let a = env.admin.pubkey();
        env.ok(
            &[ix(
                gusdc::ID,
                gusdc::accounts::Initialize {
                    admin: a,
                    config: pda(&[b"config"], &gusdc::ID),
                    mint: env.mint,
                    token_program: anchor_spl::token::ID,
                    system_program: system_program::ID,
                    rent: solana_sdk::sysvar::rent::ID,
                },
                gusdc::instruction::Initialize {},
            )],
            &[],
        );
        env.treasury = env.ata(&a);

        // Feed: config, one game's home-win feed, a first price.
        let oracle = env.oracle.pubkey();
        env.ok(
            &[ix(
                feed::ID,
                feed::accounts::InitConfig { admin: a, config: pda(&[b"config"], &feed::ID), system_program: system_program::ID },
                feed::instruction::InitConfig { oracle },
            )],
            &[],
        );
        env.feed = env.create_feed(GAME, 0);
        env.publish(500_000, T0);
        env
    }

    // ----- Transactions -----

    pub fn send(&mut self, ixs: &[Instruction], extra: &[&Keypair]) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let payer = if extra.is_empty() { &self.admin } else { extra[0] };
        let mut signers: Vec<&Keypair> = vec![payer];
        for k in extra {
            if k.pubkey() != payer.pubkey() {
                signers.push(k);
            }
        }
        if !signers.iter().any(|k| k.pubkey() == self.admin.pubkey())
            && ixs.iter().any(|i| i.accounts.iter().any(|m| m.is_signer && m.pubkey == self.admin.pubkey()))
        {
            signers.push(&self.admin);
        }
        if !signers.iter().any(|k| k.pubkey() == self.relayer.pubkey())
            && ixs.iter().any(|i| i.accounts.iter().any(|m| m.is_signer && m.pubkey == self.relayer.pubkey()))
        {
            signers.push(&self.relayer);
        }
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &signers, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        r
    }

    /// Send, panicking with the program logs on failure. Signers: the first pays (admin if none).
    pub fn ok(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionMetadata {
        match self.send(ixs, signers) {
            Ok(m) => {
                if std::env::var("CU").is_ok() {
                    for l in m.logs.iter().filter(|l| l.contains(" consumed ") && !l.contains("Tokenkeg") && !l.contains("ATokenG")) {
                        eprintln!("CU {l}");
                    }
                }
                m
            }
            Err(e) => panic!("transaction failed: {:?}\n{}", e.err, e.meta.logs.join("\n")),
        }
    }

    /// Send and expect failure; returns the logs so the error can be checked.
    pub fn fail(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> String {
        match self.send(ixs, signers) {
            Ok(m) => panic!("expected failure, got success:\n{}", m.logs.join("\n")),
            Err(e) => e.meta.logs.join("\n"),
        }
    }

    // ----- Clock -----

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn set_time(&mut self, ts: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = ts;
        c.slot += 10;
        self.svm.set_sysvar(&c);
    }

    pub fn slot(&self) -> u64 {
        self.svm.get_sysvar::<Clock>().slot
    }

    pub fn add_slots(&mut self, n: u64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.slot += n;
        self.svm.set_sysvar(&c);
    }

    // ----- Accounts -----

    pub fn get<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let acc = self.svm.get_account(key).unwrap_or_else(|| panic!("no account {key}"));
        T::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    pub fn balance(&self, token_account: &Pubkey) -> u64 {
        match self.svm.get_account(token_account) {
            Some(a) if !a.data.is_empty() => {
                anchor_spl::token::TokenAccount::try_deserialize(&mut a.data.as_slice()).unwrap().amount
            }
            _ => 0,
        }
    }

    pub fn user(&mut self, gusdc: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        let ata = self.ata(&k.pubkey());
        if gusdc > 0 {
            self.mint_to(&ata, gusdc);
        }
        k
    }

    /// gUSDC associated token account for `owner`, created if needed.
    pub fn ata(&mut self, owner: &Pubkey) -> Pubkey {
        let mint = self.mint;
        self.ata_of(owner, &mint)
    }

    pub fn ata_of(&mut self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        let i = spl_associated_token_account::instruction::create_associated_token_account_idempotent(
            &self.admin.pubkey(),
            owner,
            mint,
            &anchor_spl::token::ID,
        );
        self.ok(&[i], &[]);
        get_associated_token_address(owner, mint)
    }

    pub fn mint_to(&mut self, to: &Pubkey, amount: u64) {
        let i = ix(
            gusdc::ID,
            gusdc::accounts::AdminMint {
                admin: self.admin.pubkey(),
                config: pda(&[b"config"], &gusdc::ID),
                mint: self.mint,
                to: *to,
                token_program: anchor_spl::token::ID,
            },
            gusdc::instruction::MintTo { amount },
        );
        self.ok(&[i], &[]);
    }

    /// A zeroed account owned by `program` (an order book).
    pub fn raw_account(&mut self, program: &Pubkey, space: usize) -> Pubkey {
        let k = Keypair::new();
        let lamports = self.svm.minimum_balance_for_rent_exemption(space);
        let i = system_instruction::create_account(&self.admin.pubkey(), &k.pubkey(), lamports, space as u64, program);
        let admin = self.admin.insecure_clone();
        self.ok(&[i], &[&admin, &k]);
        k.pubkey()
    }

    // ----- Feed -----

    pub fn create_feed_ix(&self, game: &str, outcome: u8) -> (Pubkey, Instruction) {
        let h = feed::game_hash(game);
        let key = pda(&[b"feed", &h, &[outcome]], &feed::ID);
        let i = ix(
            feed::ID,
            feed::accounts::CreateFeed {
                admin: self.admin.pubkey(),
                config: pda(&[b"config"], &feed::ID),
                feed: key,
                system_program: system_program::ID,
            },
            feed::instruction::CreateFeed { game_hash: h, outcome, game_id: game.to_string() },
        );
        (key, i)
    }

    pub fn create_feed(&mut self, game: &str, outcome: u8) -> Pubkey {
        let (key, i) = self.create_feed_ix(game, outcome);
        self.ok(&[i], &[]);
        key
    }

    fn oracle_accounts(&self) -> feed::accounts::Oracle {
        feed::accounts::Oracle { oracle: self.oracle.pubkey(), config: pda(&[b"config"], &feed::ID), feed: self.feed }
    }

    /// Polymarket and Kalshi read just now, both at `price`.
    pub fn publish_ix(&self, price: u32, ts: i64) -> Instruction {
        let r = |venue| feed::Reading { venue, price_ppm: price, read_ts: ts };
        self.readings_ix(vec![r(feed::VENUE_POLYMARKET), r(feed::VENUE_KALSHI)], price, ts)
    }

    pub fn readings_ix(&self, readings: Vec<feed::Reading>, twap: u32, ts: i64) -> Instruction {
        ix(feed::ID, self.oracle_accounts(), feed::instruction::Publish { readings, twap, ts })
    }

    pub fn publish(&mut self, price: u32, ts: i64) {
        let i = self.publish_ix(price, ts);
        let o = self.oracle.insecure_clone();
        self.ok(&[i], &[&o]);
    }

    pub fn play(&mut self, kind: u8, home: u16, away: u16, period: u8, ts: i64) {
        let i = ix(feed::ID, self.oracle_accounts(), feed::instruction::Play { kind, score_home: home, score_away: away, period, ts });
        let o = self.oracle.insecure_clone();
        self.ok(&[i], &[&o]);
    }

    pub fn finalize_ix(&self, final_ppm: u32) -> Instruction {
        ix(feed::ID, self.oracle_accounts(), feed::instruction::Finalize { final_ppm })
    }

    pub fn finalize(&mut self, final_ppm: u32) {
        let i = self.finalize_ix(final_ppm);
        let o = self.oracle.insecure_clone();
        self.ok(&[i], &[&o]);
    }

    pub fn feed_state(&self) -> feed::Feed {
        self.get(&self.feed)
    }
}
