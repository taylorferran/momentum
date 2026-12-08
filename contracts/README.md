# Momentum contracts

Four Anchor programs and one shared crate, for Solana **devnet**. The design is in [`../docs/contracts.md`](../docs/contracts.md); this file is how to build, test and deploy them, and where the code differs from that spec. **Deployed to devnet**: addresses, hashes and status are in [`deployments.md`](deployments.md).

| Program | Id | What it does |
|---|---|---|
| `gusdc` | `84RWTE3Xw1a8LCrPwKzzbWAR4adJc6tKqw8uDRdFTRd5` | gUSDC, the devnet dollar (6 decimals). The admin mints any amount for house liquidity; anyone takes 100 a day from the faucet |
| `feed` | `Pui25hqNnTZ8sdGA6GBw11665xsv5YSo9nWowdRJvoq` | A game's live win chance per outcome, with scores, plays and a 64-sample history, published by one oracle key |
| `swing` | `H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT` | 5-minute Up/Down windows (and word windows), Polymarket's way |
| `perps` | `CCPm6x1yEfSi3GWrwXVJr81K68BdXoE7yh2b3hpVBgwg` | Order-book perps on win chance, Phoenix's way, settling at 0 or $1 at full time |
| `crates/book` | | The order book both exchanges match on |

The program keypairs are in `target/deploy/*-keypair.json`, which git ignores. **Keep a copy**: lose them before the first deploy and the ids above change (run `anchor keys sync` to update them if so).

## Build and test

Anchor CLI 0.31.1 and Agave CLI 4.4 or later (its `cargo-build-sbf` builds SBPF v3, the only format devnet accepts for new programs since Agave 4.5; Agave 3.x builds can't be deployed there).

```bash
cd contracts
anchor build                          # SBPF v3 programs to target/deploy (what gets deployed), IDLs to target/idl
cp target/idl/*.json idl/             # the IDLs the app reads (checked in)
cargo test -p gameday-book -p perps --lib   # unit tests: the book engine and the Perps maths
scripts/build-test-programs.sh        # SBPF v2 builds of the same source into target/litesvm
cargo test -p tests-int               # integration tests: those builds in LiteSVM
CU=1 cargo test -p tests-int -- --nocapture --test-threads=1   # also print compute units
```

The integration tests run real `.so` files in-process with LiteSVM, so no validator runs. LiteSVM 0.6 is the last version that shares Solana 2.x crates with Anchor 0.31, and it can't load SBPF v3, so the tests use a v2 build of the same source (`scripts/build-test-programs.sh`). The deployed v3 binaries were smoke-tested on devnet instead (see `deployments.md`). The heaviest instruction in them (a Perps order against a FIFO maker and a spline) uses about 67k compute units.

What they cover:
- **gUSDC:** admin-only minting, the daily faucet.
- **Feed:** only the oracle publishes, time moves forward, two venues needed, a score halts and only goes up on the side that scored, the history ring wraps, Final can't be undone.
- **Swing:** split, all four match types (normal Up, mint, merge, normal Down), market orders refunded to the fill price, Polymarket's fee, cancel, maker claims, a tie resolving Up, a fall resolving Down, a halted start resolving 50/50, the clock's drift in the price to beat (only the keeper or oracle records it, capped, and a window not recorded within 90 s is 50/50), and the vault ending at exactly zero once everyone redeems.
- **Perps:** fills at the maker's price with 3.5/0.5 bps fees, the price band, an hour of funding, settlement at $1 and withdrawal; refusing to open or liquidate while Halted, then liquidating on the first Live price with the 1% fee split; "close if they score" firing after the goal guard and a NextScoreBy order cancelled; a covered Lock-profit short riding to 99c unliquidated and settling solvent; a spline filling before FIFO at the same price.

The `Cargo.toml` pins (`anchor-lang =0.31.1`, `rust-version = "1.84"`, `blake3 1.5.5` in the lockfile) keep every crate buildable by older platform-tools too (Agave 3.x shipped Rust 1.84). To re-resolve: `CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo update`, then `cargo update -p blake3 --precise 1.5.5`.

## Deploy to devnet

Already done once; see [`deployments.md`](deployments.md), and record any new deploy or upgrade there. With Agave 4.4+ active:

```bash
solana config set --url devnet
anchor build
for p in gusdc feed swing perps; do
  solana program deploy --url devnet --program-id target/deploy/$p-keypair.json target/deploy/$p.so
done
```

The four programs lock about 4 SOL of rent, plus about as much again in a temporary buffer while each one uploads.

Then initialise, in this order (the keeper and oracle server code will do this; it isn't written yet):

1. `gusdc.initialize` from the admin wallet (creates the mint at PDA `["mint"]`). Make a treasury token account for it.
2. `feed.init_config(oracle)`, then `feed.create_feed(game_hash, outcome, game_id)` per game and outcome, where `game_hash = sha256(game_id)[..16]`.
3. `swing.init_config(keeper, resolver = oracle, fee_rate_bps = 500, window_s = 300)`.
4. `perps.create_trader(9, 0)` from the house wallet for the backstop, then `perps.init_config(keeper, backstop)`, then `perps.add_market(None)` per Feed.

**Book accounts.** Each Swing window and Perps market has its book in a plain account that the caller creates in the same transaction: `SystemProgram.createAccount` with the program as owner, zeroed, rent exempt. Sizes: `swing::BOOK_LEN` (64 orders a side, 8,264 bytes) and `perps::BOOK_LEN` (256 a side, 32,840 bytes). The account is any fresh keypair; the market stores its address.

**Creating a Swing window** takes two instructions in one transaction: `create_market(start_ts)` (or `create_word_market`), then `create_market_vaults`. They were split to stay inside the 4 KB stack limit.

## Remaining accounts

Matching settles makers in the same instruction, so the taker passes them in:
- **Swing `place_order`:** the `SwingBalance` PDA (`["balance", market, maker_wallet]`) of each maker the order may hit. Makers' proceeds land there, and they `claim` them.
- **Perps `place_order`, `trigger_conditional` and `liquidate`:** the `Trader` account of each maker and of each spline owner, writable.

Matching stops at the first resting order whose owner wasn't passed in, so a stale read of the book gives a partial fill, never a failure. Read the book account (header, then bids, then asks: see `crates/book`) to find who is at the top.

## Where the code differs from docs/contracts.md

- **gUSDC** replaces tUSDC. It is its own program so the admin can mint without limit; the faucet is on chain (100 a day per wallet).
- **Book sizes:** 64 orders a side for Swing (so a book fits in 10 KB and a window is cheap to open every 5 minutes) and 256 for Perps, not 512. The book reads its capacity from the account size, so a bigger account just works.
- **Swing makers** are credited to a per-market `SwingBalance` and `claim` it, Phoenix-seat style, rather than being paid into their wallets inside the taker's instruction.
- **Perps cross margin** values the market being traded at its live mark and every other market the account holds at the last mark it saw there. Withdrawals use those last marks too. Phoenix passes every market in; that is the follow-up if accounts start holding several markets.
- **Event triggers** compare the Feed's score and period with what they were when the order was placed. If both sides scored before a NextScoreBy order was triggered, it is cancelled as ambiguous.
- **Halted** is the Feed's status, not a separate market status. Perps markets are Open, Settling or Settled.
- **FillOrKill** that can't fill fails the transaction, which leaves the book untouched.
- **Splines** keep `top_level_hidden_take_size` and `leverage_decrease_bps` but don't act on them yet.
