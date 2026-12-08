# Built for the Solana Perps and Prediction Markets hackathon

The hackathon opened on 2026-12-01 at 13:30 UTC. Submissions close on 2026-12-08 at 21:00 UTC.

## Dated build list

The dates come from the commits and from devnet, whose deploy slots are public and can't be backdated. Each program's slots and signatures are listed in `contracts/deployments.md`.

| Date (UTC) | What | Proof |
|---|---|---|
| 2026-12-02 | The four programs written and deployed to devnet: `gusdc` (a test dollar with a faucet), `feed` (the index, the goal guard), `swing` (five-minute Up or Down windows, Polymarket's model) and `perps` (a Phoenix-style order-book perps exchange on win chance, with event triggers and covered accounts) | Deploy slots 528833126 to 528833303, about 23:45 |
| 2026-12-03 | First commit. Programs initialised. One trading account for Swing and Perps, gasless through Kora, and one-tap session keys. The app trades on devnet, and the bot runs the oracle, the keeper and the house | Commits `549dbe9` (00:07) and `a65a751` (16:34); devnet upgrade of 2026-12-03 |
| 2026-12-04 | The landing page | Commit `05d94d2` |
| 2026-12-05 | The Momentum line: one number per game that Swing trades, settling at 50% on a draw | `feed` upgrade, slot 529741484 |
| 2026-12-06 | The rename to Momentum Markets. A tie in Swing refunds both sides, and event triggers fire at the goal against the pre-goal book. The goal path reads five sources every 2 to 3 s. The bot and Kora were deployed and run against a live game | Commits `408e439` and `b75b74d`; `swing` slot 530053236, `perps` slot 530061490 |
| 2026-12-07 | Work from the judges' review (below) | `feed`, `swing` and `perps` upgrades, slots 530475186, 530475272 and 530475385; IDLs uploaded on chain |

## 2026-12-07: what changed after the review

**On chain:**

- The oracle publishes each venue's price and read time, not a single number. The program drops stale readings (20 s for an order book, 60 s for World's last trade), needs fresh Polymarket and Kalshi prices, takes the median itself and emits every reading.
- Taker orders must be co-signed by the relay, which holds them for 2 s (the speed bump).
- Event triggers cost a premium for 15 minutes of cover and can't be armed while the Feed is halted. A trigger that fires into an empty book stays armed for the next play.
- `close_window` returns a decided Swing window's rent to the keeper.
- New positions need a Feed published within the last 60 s.

**The bot:**

- It runs the full risk ladder: cancel risky orders, liquidate, backstop, then auto-deleverage.
- It pulls its quotes the moment a Feed halts. The goal's transaction reposts the pre-goal quotes for the triggers and pulls them again.
- It scans armed triggers every 3 s, so a trigger armed just before a goal is in the bundle.
- `/health` reports whether it is healthy, an alert goes to a webhook when it isn't, and on a host it restarts itself.
- Every goal is recorded, and `pnpm goal:clock` times each one against ESPN's stamp for the play. Every timing is from detection.

**The app:**

- The pages show "Market maker offline" when the Feed stops.
- Momentum's own Perps positions are listed on `/positions`.
- Every Wallet Standard wallet works, with Solflare featured.
- The default replay is now a real EPL game (Arsenal at Spurs, 2026-12-06) with Polymarket's and Kalshi's real minute prices.

**Checked on devnet on 2026-12-07:**

- A fresh wallet with no SOL bought and sold on Perps and Swing through Kora (`pnpm kora:smoke`).
- A second fresh wallet deposited, opened and closed a Perps position, placed and cancelled a take profit, and bought and sold Swing shares (`pnpm chain:smoke`).
- In a goal drill, the play landed on chain 0.98 s after detection, and both armed triggers filled at the pre-goal price 1.26 s after detection (`pnpm goal:drill`).
