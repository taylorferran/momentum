# Momentum Markets

**Trade the momentum.** Prediction markets pay you for who wins. Momentum markets pay you for every swing of the game.

- **Site:** https://www.momentummarkets.app
- **App:** https://www.momentummarkets.app/markets
- **Demo market:** https://www.momentummarkets.app/demo-market (an NFL game you control: start it, make a team score, trade it)

Live on Solana devnet with a test dollar (gUSDC). You deposit once and never need SOL. Trading needs the bot and Kora running; when they aren't, the pages say "Market maker offline".

## What it is

A new kind of market for NFL and Premier League games. It trades how a game moves while it's played, not only who wins.

- **Swing.** Five-minute Up or Down windows: which team gains in the next five minutes?
  - Back a team at 1¢ to 99¢ a share. A winning share pays $1 as soon as the window ends.
  - The price to beat is the start plus the clock's drift (where the line would go with no score), so either side can win any window, even in a blowout.
  - A window ending within 0.05 of the price to beat is a tie: 50¢ a share to both sides.
- **Perps.** Long or short a team's win chance at up to 5x, on a Phoenix-style on-chain order book. Settles at $0 or $1 at full time.
- **On a play.** Orders that fire on the score, not a price: "go long if they score", "close it if they score". They fill at the price from before the score.
- **Cross-venue view.** Every position a wallet holds on World and Polymarket, and each venue's prices side by side. Polymarket trades in the app through Jupiter.

Everything is priced on the **Momentum line**: the home side's win chance out of 100, the median of World, Polymarket and Kalshi.

## Why a single venue can't do this

- **It prices off three venues.** No one venue's thin book or big trade sets the price.
- **Orders fire on plays.** On an outcome venue, by the time you react to a score, the price has already jumped. Here a trigger fills at the pre-score price.
- **A market every five minutes.** A 40 to 45 swing is +12% held on an outcome market, and +82% on a Swing call at 55¢.

## How it works

```
 World, Polymarket (via Jupiter), Kalshi ──▶ LiveHub ──▶ the bot ──▶ Feed program (the index, on chain)
 ESPN, Jupiter scores, the venues' prices ──▶ goal path ─┘            │
                                                                      ▼
            browser ──▶ /api/relay ──▶ Kora (pays every fee) ──▶ Swing and Perps programs
```

- **Four Anchor programs on devnet:** `gusdc`, `feed`, `swing`, `perps` (`contracts/`). Addresses, deploy slots and build hashes are in `contracts/deployments.md`; the deployed bytes match the source.
- **One bot, three keys:** the oracle publishes the price, the keeper runs windows, triggers and the risk ladder, and the house quotes both sides of every market.
- **The rules live in the programs, not the bot:**
  - The Feed takes the median itself, drops stale readings (an order book over 20 s, World's last trade over 60 s), needs fresh Polymarket and Kalshi prices, and emits every reading so anyone can check it.
  - A score can only go up. The Swing program picks each window's winner.
  - If the bot stops, anyone can close a window after an hour at 50¢ a share.
  - Nobody is liquidated while the Feed is halted after a score.
- **The goal path.** The bot reads five sources every 2 to 3 s. On a score, one transaction reposts the house's pre-score quotes, plays the score, fires up to two armed triggers and pulls the quotes. Extra triggers get their own transaction with the same steps.
  - **29 scores:** median 1.09 s from detection to chain.
  - **A live NFL game (Dallas at Seattle):** an "if they score" order filled 1.24 s after detection.
  - Every transaction is linked in `HACKATHON.md`. Times start at detection; `pnpm goal:clock` measures the sources' delay against ESPN.
- **The speed bump.** Taker orders must be co-signed by the relay, which holds them 2 s, so nobody beats the house's requote by hand. The pre-score price costs a trigger premium, armed in advance.
- **No SOL, one tap.** Kora pays every fee and a trader's account rent. One Solflare approval hands trading to a browser session key that can trade but never withdraw. Any Wallet Standard wallet works.
- **Risk ladder:** cancel risky orders, liquidate through the book, backstop, then auto-deleverage.

More detail: `docs/contracts.md` (the programs) and `SPEC.md` (the app).

## Run it

Node 22+ and pnpm.

```bash
pnpm install
pnpm dev     # http://localhost:3100 (the app is /markets), no keys needed
```

To trade on devnet, also run `pnpm bot` and `pnpm kora` (see `deploy/README.md`).

| Command | What it does |
|---|---|
| `pnpm test` | 91 tests: venues, matching, replay, routes, the relay, Jupiter, the Feed, Swing and Perps rules, the devnet coder, every screen |
| `pnpm typecheck` | Route types, then `tsc --noEmit` |
| `DATA_MODE=replay pnpm dev` | Practise on a real game (Arsenal at Spurs, 2026-12-06) with the venues' real prices |
| `pnpm chain:smoke <game-id>` / `pnpm kora:smoke <game-id>` | One trade on devnet as a fresh wallet, with or without SOL |
| `pnpm goal:drill <game-id>` / `pnpm goal:clock` | Time the goal path on devnet / against ESPN |

## The business

- **Swing:** Polymarket's taker fee, `5% × p × (1 − p)`: 2.5% of the stake at 50¢.
- **Perps:** 3.5 bps taker, 0.5 bps maker, plus the house's spread (0.2¢ either side when quiet), trigger premiums and funding.
- **Example (illustration only):** a Premier League game with $50,000 of Swing and $500,000 of Perps notional makes about $1,250 + $175 in fees, plus the spread.
- **Liquidity:** the house funds market making for now. Next is a public vault (like Hyperliquid's HLP) where anyone backs the house and shares its P&L, with a withdrawal delay. Swing's book is open to any maker.

| Cost at launch | Estimate |
|---|---|
| House capital | About $20,000 at risk per result and $4,000 per Swing window: about $60,000 to $70,000 per soccer game, $45,000 per NFL game |
| Data | Licensed scores and plays per league (the biggest line, not yet quoted) |
| RPC | A paid endpoint, about $50 to $500 a month |
| Solana | About 0.000005 SOL a transaction, plus up to 0.06 SOL of rent per new trader. Window rent comes back on close |
| Hosting | A small VM in Europe (Jupiter refuses US servers) |

## Roadmap

1. More competitions: La Liga, the Champions League, the Bundesliga.
2. Every finished game as a practice replay.
3. One-tap spending caps enforced on chain.
4. A signer committee or Switchboard for the oracle.
5. The public house vault.
6. Mainnet, after a verified build, an outside audit, licensed data and a legal review per market.
