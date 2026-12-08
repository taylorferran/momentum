# Momentum Markets

**Trade the momentum.** Prediction markets pay you for who wins. Momentum markets pay you for every swing of the game.

Momentum Markets is a new kind of market for NFL and Premier League games, on Solana. It doesn't ask who wins at full time. It trades how the game moves while it is being played:

- **Swing.** Five-minute windows on the game's Momentum line: will the home side's chance be higher or lower when the window ends? Buy Up or Down from 1¢ to 99¢. A winning share pays $1 as soon as the window is decided, and the next window opens straight away. That makes a dozen or more markets per game, each paid out within minutes.
- **Perps.** Go long or short on a result's win chance at up to 5x. You can hold it for a minute or until full time. It settles at 0 or $1 when the game ends, Phoenix-style, on an on-chain order book.
- **On a play.** An order that fires on something that happens in the game rather than on a price: "if they score, go long", or "close it if they score". It fills at the price from before the goal.

Everything is priced on the **index**: the median of World, Polymarket and Kalshi for that result, read every 3 seconds.

Live on Solana devnet with a test dollar (gUSDC). You deposit once and need no SOL.

## Why a single venue can't just do this

Polymarket, Kalshi and World already let you sell an outcome position mid-game. Three things separate Momentum from them:

1. **The index spans three venues.** A venue can price only from its own book. The index is the middle of three books, so one venue's thin book or one big trade can't move it. Polymarket can't price off Kalshi's book, and neither can see World's.
2. **Orders fire on plays.** A trigger is armed against the score, not a price, and it fills against the book from before the goal. An outcome venue reprices the instant the goal happens. Its stop orders fire into a price that has already jumped.
3. **Payouts every five minutes.** A 40 to 45 swing pays +12% held on an outcome market and +82% on a Swing call at 55¢. Settled every window, the game becomes a dozen markets, and a blowout still has something to trade.

## How it runs

```
 World, Polymarket (via Jupiter), Kalshi ──▶ LiveHub ──▶ the bot ──▶ Feed program (the index, on chain)
 ESPN, Jupiter scores, the venues' prices ──▶ goal path ─┘            │
                                                                      ▼
            browser ──▶ /api/relay ──▶ Kora (pays every fee) ──▶ Swing and Perps programs
```

The work is split across four programs, the bot and a relay:

- **Four Anchor programs** on devnet (`contracts/`, addresses and deploy slots in `contracts/deployments.md`, IDLs on chain): `gusdc`, `feed`, `swing` and `perps`. Swing and Perps share one order book crate.
- **The bot** (`pnpm bot`) runs as three separate keys:
  - the oracle publishes the index;
  - the keeper opens and settles windows, fires triggers and runs the risk ladder;
  - the house quotes both sides of every market.
  Anyone can quote against the house.
- **The oracle's inputs are on chain.** Each publish carries every venue's price and the time it was read:
  - The program drops stale readings: an order book older than 20 s, or World's last trade older than 60 s.
  - It needs fresh Polymarket and Kalshi prices.
  - It takes the median itself.
  - It emits every reading (`ReadingsPublished`), so anyone can check a price against the venues.

  This makes the oracle checkable, not trustless. The route to trustless is a signer committee or a Switchboard feed. The instruction already takes raw readings, so neither needs a change to Swing or Perps.
- **The goal path.** Five sources are read every 2 to 3 s for live games: ESPN's scoreboard, ESPN's play-by-play, Jupiter's scores, Kalshi and Polymarket. When the first of them shows a goal, the bot sends one transaction per result. It does four things in order:
  1. reposts the house's quotes from before the goal;
  2. plays the goal on the Feed, which halts it;
  3. fires the armed triggers;
  4. pulls the quotes.

  **All timings are from detection.** On devnet the play landed on chain 0.98 s after detection, and the triggers filled at 1.26 s. The time from the goal itself to detection depends on the sources. `pnpm goal:clock` measures it against ESPN's own timestamps.
- **No SOL needed.** Kora (`pnpm kora`) pays every fee and the rent of a trader's accounts. One Solflare approval hands trading to a session key held in the browser. After that, every order is one tap. The session key can't withdraw.
- **The speed bump.** Taker orders must be co-signed by the relay, which holds them for 2 s. Nobody can hit the house's quotes faster than it can requote after a play. The paid way to the pre-goal price is a trigger: it costs a premium for 15 minutes of cover and can't be armed while the Feed is halted.
- **Risk.** The Perps risk ladder runs in this order: cancel risky orders, liquidate through the book, backstop, then auto-deleverage. Nobody is liquidated while the Feed is halted after a goal.

The full design is in `docs/contracts.md`, and the app's architecture is in `SPEC.md`.

## Run it

Node 22+ and pnpm.

```bash
pnpm install
pnpm dev          # the app on http://localhost:3100, no keys needed
```

To trade Swing and Perps on devnet, also run the bot and Kora (`pnpm bot`, `pnpm kora`). `deploy/README.md` covers running them on a Mac or on Railway.

| Command | What it does |
|---|---|
| `pnpm test` | 89 tests: venue decoding, matching, replay, routes, Jupiter trading, the Feed, Swing and Perps rules, the devnet coder, every screen |
| `pnpm typecheck` | Generates Next's route types, then `tsc --noEmit` |
| `/demo-market` | An NFL game you control on the real devnet programs: start it, make either team score, end it, and watch Swing, Perps and triggers react. Run the bot with `BOT_GAMES` including `demo` |
| `DATA_MODE=replay pnpm dev` | Practice on a real finished game, Arsenal at Spurs on 2026-12-06, with the venues' real minute prices |
| `pnpm chain:smoke <game-id>` / `pnpm kora:smoke <game-id>` | Trades once on devnet as a fresh wallet, with SOL or with none |
| `pnpm goal:drill <game-id>` / `pnpm goal:clock` | Times the goal path on devnet / against ESPN's stamps |
| `pnpm replay:real [...]` | Builds a replay from any finished game |

**Wallets.** Every Solana wallet that supports Wallet Standard and can sign works. Solflare is listed first and featured. You can also paste any address to view that wallet read only.

## The business

**Revenue:**

- **Swing:** a taker fee on each share bought, using Polymarket's crypto-market formula, `5% × p × (1 − p)`. At 50¢ that is 1.25¢ a share, or 2.5% of the stake.
- **Perps:**
  - Phoenix's fees: 3.5 bps taker and 0.5 bps maker;
  - the house's spread: 0.2¢ either side when the index is still, wider when it moves;
  - trigger premiums;
  - funding.

As an illustration, not data: a Premier League game with $50,000 of Swing stakes and $500,000 of Perps notional would bring in about $1,250 in Swing fees and $175 in Perps fees, plus the house's spread.

**What it costs to run:**

| Cost | Now | At launch |
|---|---|---|
| **House capital** | Test dollars | **About $20,000 at risk per result** (the house's risk budget, `lib/sim/house.ts`) and **up to about $4,000 per Swing window** (2,000 shares a side). That is **about $60,000 to $70,000 per soccer game** (three results and an open window) and about $45,000 per NFL game. Several games at once multiply it |
| Data | ESPN and Google News, free and unlicensed | Licensed scores and plays per league. This is the largest line and isn't quoted yet. The venues' own APIs are free |
| RPC | Free public endpoints, enough for a handful of viewers | A paid mainnet and devnet RPC, from about $50 to $500 a month depending on traffic |
| Solana | Kora pays about 0.000005 SOL a transaction, plus each trader's account rent once (at most 0.06 SOL) | The same. A Swing window's 0.034 SOL of rent comes back when the window closes (`close_window`); about 0.003 SOL a window stays locked in its two share mints |
| Hosting | A Mac or Railway for the bot and Kora, Vercel for the site | Railway or a small VM in Europe (Jupiter refuses US servers) |

**Plan for house capital.** The house funds the market making to begin with. Later the Perps program gets a public vault: anyone deposits, shares the house's profit and loss, and waits out a withdrawal delay so nobody can leave just before a goal (`docs/contracts.md` §8.9). Hyperliquid's HLP works the same way. Swing doesn't need the house for long, because any trader can make in its book.

## Roadmap

1. **More competitions.** La Liga, the Champions League and the Bundesliga next. Each needs a team table and source mappings.
2. **Practice on replays.** Every finished game becomes a replay with its real prices, so a new user can learn Swing and Perps on a game they watched before using real money.
3. **On-chain session caps.** A session account that enforces the one-tap caps in the program, not the browser.
4. **The oracle.** A signer committee or Switchboard.
5. **The public vault** for house capital.
6. **Mainnet**, gated on a verified build (`solana-verify`), an outside audit, licensed data and a legal review of short-dated sports trading in each market.

## Known limits

- **Devnet only, with test dollars.** No real money moves.
- **One oracle key, run by Momentum's bot.** It is checkable against the readings on chain, but it is not trustless.
- **The one-tap caps are checked only in the browser.** A session key taken from the browser could trade the whole account until it expires or is revoked. It can never withdraw.
- **One app instance.** Replay sessions, caches and every rate limit live in memory.
- **The house is the main liquidity.** If the bot stops, Swing and Perps pause: the pages say "Market maker offline", and the Perps program opens nothing new against a Feed more than 60 s old.
- **Scores and news come from unlicensed public feeds.** That is fine for a demo, but not for a launch.

`HACKATHON.md` lists what was built and when.
