# Deployments

## Devnet

Deployed 2026-12-02 (about 23:45 UTC) from the source in this folder. **Initialised 2026-12-03** (about 10:08 UTC) with `pnpm chain:setup` (see "Initialise" below). The bot (`pnpm bot`) creates each game's Feeds, Perps markets and Swing windows.

| | |
|---|---|
| Cluster | devnet, `https://api.devnet.solana.com` (Agave 4.5.0-rc.1 at deploy time) |
| Deployer and upgrade authority | `7QZVga5Yvkdso6k3PoNt2tpEMbe3yv2x8Ufne1TdewQN` (the Solana CLI default wallet, `~/.config/solana/id.json`; devnet and local use only, never used on mainnet) |
| Toolchain | Agave CLI 4.4.2, `cargo-build-sbf` 4.5.0, platform-tools v1.57, Anchor 0.31.1 |
| Binary format | SBPF v3 (devnet no longer accepts v0, v1 or v2 for new deploys) |
| Rent locked | about 4.02 SOL across the four programs |

### Programs

| Program | Program id | ProgramData | Size | Deploy slot | Deploy signature |
|---|---|---|---|---|---|
| `gusdc` | `84RWTE3Xw1a8LCrPwKzzbWAR4adJc6tKqw8uDRdFTRd5` | `DZVnXdxybCnSbyG5WeC9Lf5gTEsyXp5jmXV1AMgkaYzD` | 244,976 (upgraded 2026-12-03, slot 529072503, signature `4kBvfPqqh1V25Lkcbgr1tiE6yRnbXZdQQ2YFx3CATAgC9mre24D9DJZtFSvoiCVRUawRKH2eN7K3xr9ZpBfpP1bt`) | 528833165 | `4ktfEkbZTKTFGX1btmv8JeByyodwx6y5SMZQzNMzZi71DM99NggBWKZbbsCkxW8RKiK368rze2YXwpt36hiv8zoJ` |
| `feed` | `Pui25hqNnTZ8sdGA6GBw11665xsv5YSo9nWowdRJvoq` | `H7rUKRXpjeS8Mem86cLZ8aj9kuy8d7hsXsGR92FyXxF5` | 241,512 (upgraded 2026-12-07, slot 530475186) | 528833227 | `3NuoCTar2epuPiT6ssYSU4MJm7QidHvyZabnzGCEUeA6gtdTz5aUPSYQAsMa7GHQfX1s77GDBMVGFvYAFLQKRGDp` |
| `swing` | `H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT` | `5nzzVTA4hmtWtJ4fxPLTwSzWmwcGH8fxBtCb92QH4SJb` | 578,176 (upgraded 2026-12-07, slot 530568247) | 528833126 | `3uYR3i3R45xMGjm2eRh92CGLmePneRcNegYzxJJyv5HKyVNCQ1uFRM1cox1CYesZv2tyQ1U1e1TUeCfa9NtGN46V` |
| `perps` | `CCPm6x1yEfSi3GWrwXVJr81K68BdXoE7yh2b3hpVBgwg` | `BjBRUeCf2eXzcaiDoE1Wfy6FMcNtZjGm4Aw3R6eBdkAL` | 631,616 (upgraded 2026-12-07, slot 530475385) | 528833303 | `2iKwYfCkUViyjfSSwwmAAqntY4XL4mzxPTv1rBFy1kPGKjmScLBqEMW2Chv29TRixD8vXCworrE3r3PStpxqxVHz` |

The program keypairs are `target/deploy/<program>-keypair.json` (gitignored; back them up). Upgrades need only the upgrade authority, not these.

### Build hashes

`anchor build` from this source with the toolchain above reproduces the deployed bytes exactly (checked with `solana program dump`):

| Program | SHA-256 of `target/deploy/<program>.so` |
|---|---|
| `gusdc` | `01df420b45915d91216c3ba62a0c0d7ccbba127ec363e988a0fb62a349085d72` (2026-12-03) |
| `feed` | `32f53b7010cb2de33a0ffdafbcae55a214b3c6428419e38ebb077ab18f5cb96e` (2026-12-07) |
| `swing` | `9b5d5c6ac17968198a81981e4cd817f6ee206429bee5620ed291e30ea46cba8c` (2026-12-07, the clock's drift) |
| `perps` | `979c06d2f4b722bb2d74015fe4723e36faaca4b85373b9cd6dbfaabdcef59657` (2026-12-07) |

### IDLs on chain

Uploaded 2026-12-07 with `anchor idl init`, so explorers decode every instruction and account. After an upgrade, `anchor idl upgrade -f target/idl/<program>.json <program id> --provider.cluster devnet`.

| Program | IDL account |
|---|---|
| `gusdc` | `3nGbcArN3EUZnNGNk5tpUQwuAerUt8YDPMA2Z7APZsM7` |
| `feed` | `DpC5p3oiBcpDFfDNnBhiBVDmxCW5XGKrKUuXh2RLBruE` |
| `swing` | `6TnnrHvWcHJz3se3pigqs8mKZDnmdoeREeRKLWqxtGfG` |
| `perps` | `AWe8y6K79nqHwwRLLoQeihE2APhZFjJNKqU8GwnJdiW6` |

### Upgrade of 2026-12-07

- **Feed:** `publish` takes each venue's reading (venue, price, read time) and the program takes the median itself. Order books count for 20 s and World's last trade for 60 s; a publish without fresh Polymarket and Kalshi prices is refused, and the TWAP must sit inside the last minute's samples. Every publish emits `ReadingsPublished` with its inputs.
- **Perps:** taker orders (anything but post-only) must be co-signed by the relay key (`RELAYER`, Kora's fee payer `4BaPFEgJ6iL6cu5UvAYa9Cg89ySZXGF7QAT29vCGbu9G`), so the relay's speed bump can't be skipped; a new position needs a Feed published within 60 s. Event triggers cost a premium paid up front to the house (its `trigger_rates` per spline, set by `set_trigger_rates`), run 15 minutes, can't be armed while the Feed is halted, and wait for the next play if nothing filled instead of being spent.
- **Swing:** taker orders are relay co-signed too; `close_window` returns a decided, empty window's rent to the keeper. The word-market instructions are gone (their account fields are renamed `reserved_*`, same layout).

### Fixed addresses (derived, created on initialise)

| Account | Address | Seeds |
|---|---|---|
| gUSDC mint | `N1UUNHj9jisdvfMUjmDvCuYtmNyAj6raUKzgYnLeFrG` | `gusdc`: `["mint"]` |
| gUSDC config | `2uCy25bGvZEK85wabo9ipwAF2sHV7kSUopm3oEpnXw34` | `gusdc`: `["config"]` |
| Feed config | `ALfyehUqpg7UKUCBckpe4mTH8WHtoTnjusBXtQ41rYk6` | `feed`: `["config"]` |
| Swing config | `BxymbkcmuV9dHz3GwvU3opMtQhQESPXDakWRVqLaeX5H` | `swing`: `["config"]` |
| Perps config | `6UmjDjKrvNzwDKBQK2paB9n3wQX3x1NYMWH8EEWk8ZBP` | `perps`: `["config"]` |
| Perps vault | `BCW1NU29y2iLwkzmBCHrzUww9iD29GF5P7tqnMr2wTs9` | `perps`: `["vault"]` |
| Perps backstop trader | `5oP733jPKRib9qr5SYbtvBCTPVu2G5bon8dcUGUoSeST` | `perps`: `["trader", house, 9, 0]` (the house key, not the deployer) |
| Perps house trader (the vault, quotes through splines) | `9JLQGGkrJwF1rKCrKUAfThW39atUpaRrrh341AGF7EHy` | `perps`: `["trader", house, 1, 0]` |

### Keys and accounts made at initialise

| Role | Address | Where the key is |
|---|---|---|
| Admin (configs, `create_feed`, `add_market`, gUSDC minting) | `7QZVga5Yvkdso6k3PoNt2tpEMbe3yv2x8Ufne1TdewQN` | the deployer, `~/.config/solana/id.json` |
| Oracle (Feed publishes, plays, halts, final; Swing resolver) | `HduWC6qNXYg3f7fThVBH7YBrUncNXt2E7zrFtkgbL4jd` | `~/.config/gameday/oracle.json` |
| Keeper (Swing windows, funding, triggers, liquidation, settlement) | `CLxYf6UkzpVZU1DV4Q7XFtXGL5B3oSZzmF2BJPrc2sFh` | `~/.config/gameday/keeper.json` |
| House (the vault's splines and the Swing quotes) | `DYm8nt9Vs2VuuCPZys4Y37tnrQN7ydmKTSqLxT9QbhHB` | `~/.config/gameday/house.json` |

The three bot keys live outside the repo on the machine that ran setup; back them up. Lose them and the configs need `set_oracle` and `set_config` from the admin to name new ones.

| Account | Address |
|---|---|
| Fee treasury (the admin's gUSDC account; both exchanges' fees) | `6U8z1GadasDZ3QdChGrNYgGaMuAGzXAQLBLi1Hi25tVS` |
| House gUSDC (Swing escrow) | `GS9nk68f9cA5h3cWiVCGWnFgMfAcmJudd1sG8E9UGmFa` |

Funding at initialise: 1,000,000 gUSDC minted to the house; $200,000 deposited to the house trader and $50,000 to the backstop; $750,000 left in the house wallet for Swing quotes. SOL: 1 to the oracle, 4 to the keeper, 1 to the house (the bot tops them up from the admin).

Configs: Swing fee 500 bps, 300 s windows; Perps tiers 5x to 10,000 contracts, 3x to 50,000, 2x above.

### Per-game accounts

Made by the bot as games come up; Swing windows (one per result every 5 minutes) aren't listed. The first game, used to test the bot:

| `epl-2026-12-03-ful-tot` | Feed | Perps market | Book |
|---|---|---|---|
| home | `4ymXHgrUVFDm2KT9nHaL2YPwKxJ7NMzPFtrLjLcKDUL3` | `2exUPVy2EVieop6vpsivwnbCqMFjTtUwR5VJTC543kih` | `7hfsqqCJvtoyLSmNT3DXSWiquL7jDLBiemtGTD3mj8uT` |
| draw | `ECPhLH7XQk8Cf3yHNBmRq14bVmazGmLWmHVogt489aD9` | `6i3ERcjW1xnYiGKkkgp9ashmNvrxuVS4e7dnZ2V2eE45` | `2NJ2bLrePRpGNeRAfapJe4cRWff2uM4eyRNz4YBsErLC` |
| away | `HVkj4PYz2yMY1eyte2az1q6ZYRYaAPVwco9ij8bFwYAa` | `FQ25X8n7TxYrjdXidUykkPfktGxTjniFCEeJVSn8Fs6C` | `DV7HRA6Kou3qTqe7UVfNeyKs2bhTTKHUrjYdHFdZv7fy` |

Checked on 2026-12-03 with `pnpm chain:smoke`: a fresh wallet deposited, bought 100 home contracts from the house spline at 55.0¢ and closed them, placed and cancelled a TP, and bought 10 Swing Up at 46¢; the 10:15 UTC windows were created, priced, resolved and cleared by the bot.

### Checked after deploy

Simulated on devnet (no state written):
- `gusdc.initialize` ran to completion (18,377 compute units), including the mint creation through the token program.
- `feed.init_config` ran to completion (6,230 compute units).
- `swing` and `perps` load and dispatch: an unknown instruction returns Anchor's error 101.

### Initialise

Done 2026-12-03 with `pnpm chain:setup` (`scripts/chain-setup.ts`, safe to run again: it skips what exists). The order, from `README.md`:

1. `gusdc.initialize` from the admin wallet, then a treasury token account for the mint.
2. `feed.init_config(oracle)`, then `feed.create_feed(game_hash, outcome, game_id)` per game and outcome.
3. `swing.init_config(keeper, resolver = oracle, fee_rate_bps = 500, window_s = 300)`.
4. `perps.create_trader(9, 0)` from the house wallet (the backstop), `perps.init_config(keeper, backstop)`, then `perps.add_market(None)` per Feed.

The IDLs are in `idl/`. They are not uploaded on chain.

### Upgrade

With Agave 4.4 or later active:

```bash
cd contracts
anchor build
solana program deploy --url devnet --program-id target/deploy/<program>-keypair.json target/deploy/<program>.so
```

A binary larger than the program account needs `solana program extend <program-id> <bytes> --url devnet` first. Deploy `perps` before `swing` (Swing calls into it).

## History

| Date | Cluster | Change |
|---|---|---|
| 2026-12-02 | devnet | First deploy of `gusdc`, `feed`, `swing`, `perps` |
| 2026-12-03 | devnet | Initialised: configs, gUSDC mint, bot keys, house and backstop traders and their funding |
| 2026-12-03 | devnet | Upgrade (one account, gasless): `swing.place_order_acct` and `swing.settle`; `perps.create_isolated`, `deposit_to`, `swing_pay`, a `payer` on `create_trader`, and orders accepted from the owner as well as its `position_authority`; `gusdc.faucet` takes a `payer` and makes the token account. Programs extended first (`solana program extend`). Faucet set to 1,000 gUSDC a day; relayer key (Kora's fee payer, `4BaPFEgJ6iL6cu5UvAYa9Cg89ySZXGF7QAT29vCGbu9G`) funded with 2 SOL |
| 2026-12-05 | devnet | Upgrade `feed` (the Momentum line): `create_feed` takes outcome 3, the share, and `finalize` lets only the share settle at 500_000 (a draw). Program account extended by the CLI to 222,600 bytes. Slot 529741484, signature `2TWkYUUH9r3gujUPPhMZ9RVtJsDxAjwmdLJbHTLVRrcJ9xvAAynpdkAWFENDUuYDfkWQmxBv4tkpEbHjmiFbQAJq`; the deployed bytes match `target/deploy/feed.so` (sha256 `afb25292…81265`). IDL unchanged but for one doc comment |
| 2026-12-06 | devnet | Upgrade `swing` (a tie refunds both sides): `resolve` makes a window whose final TWAP is within `TIE_PPM` (500 ppm, 0.05 on the screen's 0 to 100 scale) of its price to beat 50/50 (`STATUS_HALF`, 50¢ a share either side) instead of Up. Program account extended by the CLI to 600,360 bytes. Slot 530053236, signature `2PSj6GDrVWhJeaPouX2bkRdgyLNmtJEyis3JuyJzMFAf7tCF8p6BWA5JByusW5wBx1tvyvUmr7XUcLPAqjaPQirH`; the deployed bytes match `target/deploy/swing.so` (sha256 `f5a2a468…bad958`). IDL unchanged but for one doc comment. Windows resolved before this slot keep the old rule |
| 2026-12-06 | devnet | Upgrade `perps` (triggers at the goal): `trigger_conditional` fires an event trigger while the Feed is halted, and lets it open a position then, so the bot sends it in the same transaction as the `play` and it fills against the book as it stood before the goal. TP/SL still wait for a Live Feed; plain orders still can't open while halted. Slot 530061490, signature `25VTWYTJx2wqUTYDAM1Vi6mCdxJjebvcZe7eKvKDmiaJax3pv4YHFtAQsNtBYNAKfoWA9b8o79cm3ipAXrR7sMff`; the deployed bytes match `target/deploy/perps.so` (sha256 `2ac60462…262098`). IDL unchanged but for one doc comment |
| 2026-12-06 | devnet | Drill: `nfl-2026-12-13-chi-mia` given a pretend home goal (`pnpm goal:drill`), so its devnet score moves for good (3-0 after the drills of 2026-12-07). Don't use that game for anything else |
| 2026-12-07 | devnet | Upgrade `feed`, `swing`, `perps` (slots 530475186, 530475272, 530475385; see "Upgrade of 2026-12-07" above): readings with read times and the median on chain, relay co-signed takers, trigger premium and arming rules, `close_window`. IDLs uploaded on chain |
| 2026-12-07 | devnet | Upgrade `swing` (the clock's drift, `docs/contracts.md` §5): `record_beat(drift_ppm)` is signed by the keeper or the oracle and sets the price to beat to the start's TWAP plus the drift, capped at 50,000 ppm and recorded within 90 s of the start (else `resolve_invalid` makes the window 50/50). The drift is kept in `SwingMarket.drift_ppm`, carved from `reserved_c`, so the layout is unchanged and older windows read 0. `BeatRecorded` gains `start_ppm` and `drift_ppm`. Program account extended by the CLI to 578,176 bytes. Slot 530568247, signature `3eQzKDLwpCfTh3QVHLkWVJxbPxYJGdKwq4X8e6ZeSYCM6Gbg8GoKAFn8N74GvoLFk6tmHutncThwCY9AgdBpFNdK`; the deployed bytes match `target/deploy/swing.so` (checked with `solana program dump`). IDL upgraded on chain. A bot older than this upgrade can't record a price to beat: its windows resolve 50/50 |
