# Deployments

## Devnet

Deployed 2026-12-02 (about 23:45 UTC) from the source in this folder. The programs are deployed but **not initialised**: no config accounts, no gUSDC mint, no Feeds or markets exist yet (see "Initialise" below).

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
| `gusdc` | `84RWTE3Xw1a8LCrPwKzzbWAR4adJc6tKqw8uDRdFTRd5` | `DZVnXdxybCnSbyG5WeC9Lf5gTEsyXp5jmXV1AMgkaYzD` | 236,272 | 528833165 | `4ktfEkbZTKTFGX1btmv8JeByyodwx6y5SMZQzNMzZi71DM99NggBWKZbbsCkxW8RKiK368rze2YXwpt36hiv8zoJ` |
| `feed` | `Pui25hqNnTZ8sdGA6GBw11665xsv5YSo9nWowdRJvoq` | `H7rUKRXpjeS8Mem86cLZ8aj9kuy8d7hsXsGR92FyXxF5` | 222,528 | 528833227 | `3NuoCTar2epuPiT6ssYSU4MJm7QidHvyZabnzGCEUeA6gtdTz5aUPSYQAsMa7GHQfX1s77GDBMVGFvYAFLQKRGDp` |
| `swing` | `H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT` | `5nzzVTA4hmtWtJ4fxPLTwSzWmwcGH8fxBtCb92QH4SJb` | 515,680 | 528833126 | `3uYR3i3R45xMGjm2eRh92CGLmePneRcNegYzxJJyv5HKyVNCQ1uFRM1cox1CYesZv2tyQ1U1e1TUeCfa9NtGN46V` |
| `perps` | `CCPm6x1yEfSi3GWrwXVJr81K68BdXoE7yh2b3hpVBgwg` | `BjBRUeCf2eXzcaiDoE1Wfy6FMcNtZjGm4Aw3R6eBdkAL` | 585,776 | 528833303 | `2iKwYfCkUViyjfSSwwmAAqntY4XL4mzxPTv1rBFy1kPGKjmScLBqEMW2Chv29TRixD8vXCworrE3r3PStpxqxVHz` |

The program keypairs are `target/deploy/<program>-keypair.json` (gitignored; back them up). Upgrades need only the upgrade authority, not these.

### Build hashes

`anchor build` from this source with the toolchain above reproduces the deployed bytes exactly (checked with `solana program dump`):

| Program | SHA-256 of `target/deploy/<program>.so` |
|---|---|
| `gusdc` | `20a297933e3570824b0e2234a9d6f5a9d6f899caa0166fce1916832245e664e0` |
| `feed` | `e289da05f71877e53ba14e3fc4773def0c697d63a7db7cb788719424116c2b1b` |
| `swing` | `d587088014bd9c5f8fbe0997ba1f9fd6b223dde08c7fb9256c4c84652180e07d` |
| `perps` | `a4d096374612c15299fcddd79bcb444086eeab5843d324eb00fb66569eb1afc2` |

### Fixed addresses (derived, created on initialise)

| Account | Address | Seeds |
|---|---|---|
| gUSDC mint | `N1UUNHj9jisdvfMUjmDvCuYtmNyAj6raUKzgYnLeFrG` | `gusdc`: `["mint"]` |
| gUSDC config | `2uCy25bGvZEK85wabo9ipwAF2sHV7kSUopm3oEpnXw34` | `gusdc`: `["config"]` |
| Feed config | `ALfyehUqpg7UKUCBckpe4mTH8WHtoTnjusBXtQ41rYk6` | `feed`: `["config"]` |
| Swing config | `BxymbkcmuV9dHz3GwvU3opMtQhQESPXDakWRVqLaeX5H` | `swing`: `["config"]` |
| Perps config | `6UmjDjKrvNzwDKBQK2paB9n3wQX3x1NYMWH8EEWk8ZBP` | `perps`: `["config"]` |
| Perps vault | `BCW1NU29y2iLwkzmBCHrzUww9iD29GF5P7tqnMr2wTs9` | `perps`: `["vault"]` |
| Perps backstop trader (if the house uses the deployer wallet, portfolio 9) | `Em7u4NEaeQZAH96QSqh5kTY1Fpb5Ym2Ew5TKF5P9Fxub` | `perps`: `["trader", 7QZV…, 9, 0]` |

Per-game accounts (Feeds, Swing windows, Perps markets, books) are listed here as they are created.

### Checked after deploy

Simulated on devnet (no state written):
- `gusdc.initialize` ran to completion (18,377 compute units), including the mint creation through the token program.
- `feed.init_config` ran to completion (6,230 compute units).
- `swing` and `perps` load and dispatch: an unknown instruction returns Anchor's error 101.

### Initialise

Not done yet. The order, from `README.md`:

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

## History

| Date | Cluster | Change |
|---|---|---|
| 2026-12-02 | devnet | First deploy of `gusdc`, `feed`, `swing`, `perps` |
