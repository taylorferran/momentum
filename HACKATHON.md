# Built for the Solana Perps and Prediction Markets hackathon

The hackathon opened on 2026-12-01 at 13:30 UTC. Submissions close on 2026-12-08 at 21:00 UTC.

## Dated build list

The dates come from the commits and from devnet, whose deploy slots are public and can't be backdated. Each program's slots and signatures are listed in `contracts/deployments.md`.

| Date (UTC) | What | Proof |
|---|---|---|
| 2026-12-02 | The four programs written and deployed to devnet: `gusdc` (a test dollar with a faucet), `feed` (the index, the goal guard), `swing` (five-minute Up or Down windows, Polymarket's model) and `perps` (a Phoenix-style order-book perps exchange on win chance, with event triggers and covered accounts) | Deploy slots 528833126 to 528833303, about 23:45 |
| 2026-12-03 | First commit. Programs initialised. One trading account for Swing and Perps, gasless through Kora, and one-tap session keys. The app trades on devnet, and the bot runs the oracle, the keeper and the house | Commits `549dbe9` (00:07) and `a65a751` (16:34); `gusdc` upgrade, slot 529072503 (15:42) |
| 2026-12-04 | The landing page | Commit `05d94d2` |
| 2026-12-05 | The Momentum line: one number per game that Swing trades, settling at 50% on a draw | `feed` upgrade, slot 529741484 |
| 2026-12-06 | The rename to Momentum Markets. A Swing window that ends level with the price to beat (within 0.05) is a tie and pays 50¢ a share to both sides, and event triggers fire at the goal against the pre-goal book. The goal path reads five sources every 2 to 3 s. The bot and Kora were deployed and run against a live game | Commits `408e439` and `b75b74d`; `swing` slot 530053236, `perps` slot 530061490 |
| 2026-12-07 | Work from the judges' review (below) | `feed`, `swing` and `perps` upgrades, slots 530475186, 530475272 and 530475385; IDLs uploaded on chain; `swing` again at slot 530568247 (19:31), the clock's drift in the price to beat |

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
- In a goal drill, the play landed on chain 0.98 s after detection, and both armed triggers filled at the pre-goal price 1.26 s after detection (`pnpm goal:drill`). See "The goal drill" below, and "Every goal the bot has played" for all 29 goals, including a trigger filled on a live NFL game.

## The goal drill (2026-12-07)

`pnpm goal:drill nfl-2026-12-13-chi-mia` on the drill game: a fresh wallet armed "if the home side scores, go long", and the bot was told of a pretend home touchdown (3-0) at 14:16:30.660 UTC. The bot sent one transaction that put the house's pre-goal quotes back up, played the score on the Feed, fired both armed triggers and pulled the quotes again:

- **Transaction:** [`5cco62PmtTqDyyZ4sqWgTT2p56TSsZph1ZKLBRjnfGWiQPbBdfgFwCeWWmKYArNrDUxfCdS87wbyT4uZrRiQ3yrp`](https://explorer.solana.com/tx/5cco62PmtTqDyyZ4sqWgTT2p56TSsZph1ZKLBRjnfGWiQPbBdfgFwCeWWmKYArNrDUxfCdS87wbyT4uZrRiQ3yrp?cluster=devnet), slot 530489290, block time 14:16:31 UTC.
- **Its instructions, in order:** `update_spline` (the quotes up), `play`, `trigger_conditional` twice (each logs its fill), `update_spline` (the quotes down).
- **The accounts:** the home Feed `Ajo3CfC6eLo2iKH3dvZXpyhfCT4ytVLxzYN1qDriXJTP` and its Perps market `H6btHvMWaZtYFcf6uBwCeqqFM5EVJ6MZ8dofWfFqdkLC`.

The 0.98 s (sent and confirmed) and 1.26 s (both triggers filled) are the bot's own clock from detection, written to its goal log (`.cache/goals.jsonl`). The chain shows the slot and the second the transaction landed in, which bounds them, not the milliseconds. An earlier drill the same day (2-0, at 14:13:18 UTC) took 1.03 s to send, with its one trigger filled at 1.18 s. The time from a real goal to detection depends on the sources; `pnpm goal:clock` measures it against ESPN's stamps for each play.

## Every goal the bot has played (2026-12-07 to 2026-12-08)

The drill above is one of 29 goals the bot has played on devnet. Each one is in the goal log with its timings, and each one has a transaction on devnet, listed below. They come from three places:

- **Drill:** `pnpm goal:drill`, a pretend goal on the drill game, with real armed triggers.
- **Demo game:** someone pressed a team's Score button on `/demo-market`. That score goes down the same goal path as a real one.
- **Live game:** a real NFL game, Dallas at Seattle (game id `nfl-2026-12-07-dal-sea`, US date; 2026-12-08 UTC). ESPN's scoreboard was the first source to show each score.

### Best results

| | Result | Transaction |
|---|---|---|
| **A trigger on a live NFL game** | Seattle's touchdown: the goal on chain 1.10 s after detection, and an armed "if they score" order filled at 1.24 s. The transaction runs the same four steps as the drill: `update_spline`, `play`, `trigger_conditional`, `update_spline` | [`36TX4B8U…`](https://explorer.solana.com/tx/36TX4B8UNBtAh3FFqaH916zqKCxqCCi8fJy5EeTjt6XNiEr7QBKvnd4M6MVu4rQQRsRUCgnfSYyq3TjKQzkn7PGq?cluster=devnet) |
| Fastest goal to chain | 0.83 s after detection (`nfl-2026-12-07-chi-ten`, a demo game, 21-7) | [`3c5p7yCt…`](https://explorer.solana.com/tx/3c5p7yCt5Nybp7oEZajRAeGCz6hRHy14EavzTmxZBXrWMqGuJuszWevC9NMVYGhuLvFTEbjw7gX8mT71HBJPGcFT?cluster=devnet) |
| Live game, all 4 scores | On chain 1.10 s to 1.36 s after detection | rows 26, 27, 28, 29 below |

### Across all 29 goals

- **Goal on chain:** median 1.09 s after detection, from 0.83 s to 1.43 s. Every goal's transactions confirmed.
- **Armed triggers:** 5 goals had triggers armed against them, and every trigger filled: median 1.26 s after detection, from 1.18 s to 1.51 s.

As with the drill, the milliseconds are the bot's own clock from detection, in its goal log (`.cache/goals.jsonl`). The chain bounds them with each transaction's slot and block time.

### What these times don't include

Every time here starts when the bot first sees the score. On the live game, `pnpm goal:clock` matched two of the scores to ESPN's own time for the play: its scoreboard showed them 83 s and 104 s later. So on that game, almost all of the time from the goal to the chain was the wait for the scoreboard, not Momentum.

The venues price a goal sooner than the scoreboard shows it: on 2026-12-06, ESPN was 70 s behind Polymarket. That is why the house pulls its quotes the moment a winner price jumps 8¢, and why triggers fill at the quotes from before that jump. A faster, licensed scores feed is on the list for launch.

### All 29 goals

Score is home-away. Times are from detection; "Triggers filled" gives the time and how many filled. The transaction is the trigger transaction where there was one, and otherwise the first `play` to confirm (each goal sends one per Feed).

| # | Game | Score | Source | Detected (UTC) | On chain | Triggers filled | Transaction |
|---|---|---|---|---|---|---|---|
| 1 | `nfl-2026-12-13-chi-mia` | 2-0 | Drill | 2026-12-07 14:13:18 | 1.03 s | 1.18 s (1) | [`wocdQUuB…`](https://explorer.solana.com/tx/wocdQUuBqDRbqtm5TnzrRS9tCsHrmvGuULBYUHs3vYWM5USSXMU4bR76vCavSt74oQsaKMeqSkvwrrjdkz8ejVk?cluster=devnet) |
| 2 | `nfl-2026-12-13-chi-mia` | 3-0 | Drill | 2026-12-07 14:16:30 | 0.98 s | 1.26 s (2) | [`5cco62Pm…`](https://explorer.solana.com/tx/5cco62PmtTqDyyZ4sqWgTT2p56TSsZph1ZKLBRjnfGWiQPbBdfgFwCeWWmKYArNrDUxfCdS87wbyT4uZrRiQ3yrp?cluster=devnet) |
| 3 | `nfl-2026-12-07-chi-ten` | 7-0 | Demo game | 2026-12-07 19:40:54 | 1.03 s | - | [`sxoMoRtd…`](https://explorer.solana.com/tx/sxoMoRtdRtqz6sE2Zo7eowehuYMU46eEBDqNtpw8GRv1gaxTeDUneKFbkqDWUcvQfowqZP4msguwNZ3BZh7KGHU?cluster=devnet) |
| 4 | `nfl-2026-12-07-chi-ten` | 14-0 | Demo game | 2026-12-07 19:42:06 | 1.09 s | - | [`2dc9ZUjk…`](https://explorer.solana.com/tx/2dc9ZUjkRhkMuNnK1srmnk6PkDmVfAxisd5axnW8bdcNsKu4pfoAsNYHFHbXXyu3dZmTYY9kSE9u4wBETgGbKihV?cluster=devnet) |
| 5 | `nfl-2026-12-07-chi-ten` | 14-7 | Demo game | 2026-12-07 19:58:57 | 1.03 s | - | [`4ZjJbHSE…`](https://explorer.solana.com/tx/4ZjJbHSE2LVu2XssonqDB8DVdEhZuAqjmxUHJqGsoWyrKQV3k2mM1ECPtYCoWP3Eu9yR8iDSa3eZ4khPGRStStoz?cluster=devnet) |
| 6 | `nfl-2026-12-07-chi-ten` | 21-7 | Demo game | 2026-12-07 20:16:52 | 0.83 s | - | [`3c5p7yCt…`](https://explorer.solana.com/tx/3c5p7yCt5Nybp7oEZajRAeGCz6hRHy14EavzTmxZBXrWMqGuJuszWevC9NMVYGhuLvFTEbjw7gX8mT71HBJPGcFT?cluster=devnet) |
| 7 | `nfl-2026-12-07-nyg-was` | 3-0 | Demo game | 2026-12-07 23:30:33 | 1.15 s | - | [`RqabAneb…`](https://explorer.solana.com/tx/RqabAnebwyFKzW8TgyR5bW7zzaJ97NyDntLoQBPZRV2Vh8PM5nA4AVRk8WvcJo3Sc9pB7oYko1dDti5PWhf5rz2?cluster=devnet) |
| 8 | `nfl-2026-12-07-kc-buf` | 0-7 | Demo game | 2026-12-07 23:43:08 | 1.43 s | - | [`25hhSaNv…`](https://explorer.solana.com/tx/25hhSaNvY5D68taWnhVdgZmp8rhWwxh8wzH45qjJnKZPuFiwnGfWZyKNUxXWWC35ABsG3PeRBy9y2WMDbyL9mG3v?cluster=devnet) |
| 9 | `nfl-2026-12-07-kc-buf` | 7-7 | Demo game | 2026-12-07 23:44:49 | 1.08 s | 1.51 s (1) | [`3tULvHnP…`](https://explorer.solana.com/tx/3tULvHnPPWu7HDWZctJ9cb6VTEHfXHuzeM1EfxZiwG6jkiFakm5pJp21carJy81zuoi51U4A2LkAcHdDH63K95CM?cluster=devnet) |
| 10 | `nfl-2026-12-07-kc-buf` | 7-14 | Demo game | 2026-12-07 23:46:43 | 1.02 s | 1.31 s (1) | [`5TiFC128…`](https://explorer.solana.com/tx/5TiFC128D6fQgudauToTtfyhK4SF8Fn5zzbMFc4gzCjeeiqjBWhKGqT2qH7VXBQvzo8rNci6xEe6TtmxyN8YRPxi?cluster=devnet) |
| 11 | `nfl-2026-12-07-kc-buf` | 7-17 | Demo game | 2026-12-07 23:47:58 | 1.15 s | - | [`4maCnjCY…`](https://explorer.solana.com/tx/4maCnjCYh8WUeJhaz38j7bUceS4xa88oYTsJbHpKRKdpAysLu44vnFvQLzkVYp6KfRMWbL3gbn2Jvy6rn1pyr9q7?cluster=devnet) |
| 12 | `nfl-2026-12-07-kc-buf` | 14-17 | Demo game | 2026-12-07 23:52:57 | 1.29 s | - | [`4KJg5pnP…`](https://explorer.solana.com/tx/4KJg5pnPoP2Kw8qNzoD46oxsyao42KCNghuQ2cRjDhaKD71C3miT9AK2wsPBugL48iCzHHGK1Pdvb5hJimKbFXts?cluster=devnet) |
| 13 | `nfl-2026-12-07-kc-buf` | 14-24 | Demo game | 2026-12-07 23:58:08 | 1.35 s | - | [`4xd1nvK8…`](https://explorer.solana.com/tx/4xd1nvK87MWNsZ1o12hZsnQbKop2fCSckjn5F2FGcCkby4w5JmaGQfRfq672ibs7QHUNGu7f5wzhbdbuCvyTgKzY?cluster=devnet) |
| 14 | `nfl-2026-12-07-kc-buf` | 14-31 | Demo game | 2026-12-07 23:59:38 | 1.20 s | - | [`3DuPBoLd…`](https://explorer.solana.com/tx/3DuPBoLdk8d1xBgxeCHAbpQmUn5Woqs7LvtYvWV8oZoib3vQrrXhsjDMp8TwfVFzUqcd89i1LUe7vzd6iBU3j22L?cluster=devnet) |
| 15 | `nfl-2026-12-07-kc-buf` | 14-38 | Demo game | 2026-12-08 00:00:01 | 1.41 s | - | [`5PZRoa1R…`](https://explorer.solana.com/tx/5PZRoa1RhnQ8WpcK4mbyAF6mrecnftDPQrGiUZCcTZHz9cgDQ6X3eqkWQXp9s7PFEe8VPQ32gTZsphMGVtjvAdB2?cluster=devnet) |
| 16 | `nfl-2026-12-07-kc-buf` | 14-45 | Demo game | 2026-12-08 00:00:20 | 0.98 s | - | [`5V4gfqKd…`](https://explorer.solana.com/tx/5V4gfqKdeDwRXVd1a583t2J3CoiAyD64nmhz8tVsiy6X8BXV9dtHgQvyGbsmKofEByBdZTD7jcP8cBEcwtqwdxxP?cluster=devnet) |
| 17 | `nfl-2026-12-07-kc-buf` | 17-45 | Demo game | 2026-12-08 00:02:08 | 1.01 s | - | [`3WFiJh6g…`](https://explorer.solana.com/tx/3WFiJh6gubU5TKJZ8zStnWpEqB2YXHGeLLn9KH81u4SGiWFWkTkSUAMADXzxfJX25rhr3XNbiDxB19ie976ATw1m?cluster=devnet) |
| 18 | `nfl-2026-12-07-kc-buf` | 17-52 | Demo game | 2026-12-08 00:06:43 | 1.40 s | - | [`5VYyCa86…`](https://explorer.solana.com/tx/5VYyCa8624c321N8X7TtS91CRjJfYy6JE8fMJz7XEemVUTfHPKQyxaRiuTfR5Wh8HtNAHrRWwL9dwHKDAZSMiDoW?cluster=devnet) |
| 19 | `nfl-2026-12-07-kc-buf` | 20-52 | Demo game | 2026-12-08 00:12:04 | 1.12 s | - | [`AKB6puAR…`](https://explorer.solana.com/tx/AKB6puAR1GqVjb6bcbGty872fhoUFvvUiEBEmgkgYoYsfPNe7VoCjKg3J3ihmf3BH93DD5KKot7RLa62q5bgC6T?cluster=devnet) |
| 20 | `nfl-2026-12-07-sf-gb` | 3-0 | Demo game | 2026-12-08 00:37:34 | 0.88 s | - | [`4WixS2cP…`](https://explorer.solana.com/tx/4WixS2cPiw59VaFuTxtHmCphBz391yxykiJB3So2w9GPJTx8ad6SqiBvA4ZdRNoPz9XELby6HiAYknqq5Ckf4akv?cluster=devnet) |
| 21 | `nfl-2026-12-07-det-phi` | 7-0 | Demo game | 2026-12-08 00:42:32 | 1.38 s | - | [`3oiq3DUR…`](https://explorer.solana.com/tx/3oiq3DURCgNPtAgtF5vsT7t7vJTAFH5Fjf5fv1KUkEwhEMVEbdWSQdxvX68TPiVr8DyADYX9tbxuGz31zqaaVXw9?cluster=devnet) |
| 22 | `nfl-2026-12-07-det-phi` | 14-0 | Demo game | 2026-12-08 00:42:50 | 0.99 s | - | [`3dcYUSHM…`](https://explorer.solana.com/tx/3dcYUSHMP7rNhJBFfZQLUnePbKkYbpni7wPwej5hRjwrJCDyxQv7gueb1Q4chvfQeftLscy9kAR2XBSbuNE1J47q?cluster=devnet) |
| 23 | `nfl-2026-12-07-det-phi` | 14-7 | Demo game | 2026-12-08 00:49:17 | 1.02 s | - | [`RiHrF29u…`](https://explorer.solana.com/tx/RiHrF29uxvt74rScYfoPcmWUCsmFedVTVRkdBHZhLedfrj4cwEB38dex2FMaGA11H2YQvn6dVrHXWDpWEJsNyV5?cluster=devnet) |
| 24 | `nfl-2026-12-07-det-phi` | 14-14 | Demo game | 2026-12-08 00:52:45 | 1.04 s | - | [`2zTfq1Pd…`](https://explorer.solana.com/tx/2zTfq1Pdvgd4E3ZcZ8Wn6LpCCskWxQ9JZawB3AEguYuwQWFpmnEdFEBBQeYo58wYZxCxKJLrfSwB5Mms7nGFE5zD?cluster=devnet) |
| 25 | `nfl-2026-12-07-det-phi` | 17-14 | Demo game | 2026-12-08 00:53:11 | 1.00 s | - | [`3sAq5jcB…`](https://explorer.solana.com/tx/3sAq5jcBtbcquqQZ3MzEzJUwfNNPpWRiYt6zf3hZH21osgMwz4dh83c3bcK5HV7CaQPTZN2YYUbSKugwVZ8Aoxmm?cluster=devnet) |
| 26 | `nfl-2026-12-07-dal-sea` | 0-6 | Live game | 2026-12-08 01:18:50 | 1.19 s | - | [`3Ay35sU7…`](https://explorer.solana.com/tx/3Ay35sU7CxRv4YcyBituCa1egjTdWNE39xx1CpUAJNArQxd9oLeRQTsvXA1C7dwXt3UPG1FrgzpXfJ8L15Ywfp4H?cluster=devnet) |
| 27 | `nfl-2026-12-07-dal-sea` | 0-7 | Live game | 2026-12-08 01:19:21 | 1.36 s | - | [`4KmggrLH…`](https://explorer.solana.com/tx/4KmggrLHc7tCPWrpT94cap4fhjNEcTi7Qfg6Yduc1GqzXYkAQ6REWEgCGvo86Y3dzP8jrxdCxA2oppkDs2Za7YQv?cluster=devnet) |
| 28 | `nfl-2026-12-07-dal-sea` | 6-7 | Live game | 2026-12-08 01:28:32 | 1.10 s | 1.24 s (1) | [`36TX4B8U…`](https://explorer.solana.com/tx/36TX4B8UNBtAh3FFqaH916zqKCxqCCi8fJy5EeTjt6XNiEr7QBKvnd4M6MVu4rQQRsRUCgnfSYyq3TjKQzkn7PGq?cluster=devnet) |
| 29 | `nfl-2026-12-07-dal-sea` | 7-7 | Live game | 2026-12-08 01:29:31 | 1.11 s | - | [`35AK1RGR…`](https://explorer.solana.com/tx/35AK1RGRN3S2RRG4CbAeEoYSWmZqUDWdkmCpXJqYFqcQ9DpTouxv4189Fygb8WRYCzgo6G2VHracd8QdomM63HCp?cluster=devnet) |
