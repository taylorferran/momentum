# Momentum Markets: spec

The working reference for this repo: what the product is, how it is built, what each source gives, and what is left to do. Keep it current when an architectural fact changes.

## 1. The product

**Momentum Markets** (tagline: *Trade the momentum*) is a new kind of market: a **momentum market** trades the swing of an **NFL or soccer** game while it happens, not its final outcome the way World, Polymarket and Kalshi's outcome markets do. Two of them: **Swing**, five-minute windows on which team gains on the game's one number (the Momentum line), and **Perps**, up to 5x on a result's win chance, both priced on the median of **World**, **Polymarket** (through Jupiter) and **Kalshi**. Around them sits the cross-venue view it grew from: every position a Solana wallet holds on the game, each venue's price side by side, and the score, plays and news. Bets held elsewhere can be locked in with a perps hedge (Lock profit). **Mentioned** word markets are built in but hidden for now (`SHOW_MENTIONED`). It answers Solana's "Game-Day Mode for Prediction Markets" request for startups: one place to see all your open bets, follow the games, and find markets next to the ones you hold.

- **NFL and soccer only.** The slate is NFL and the Premier League. NBA and NHL teams stay in `lib/matching/teams.ts` so World's names resolve to the right league ("FLA Panthers" is hockey), but those games are not on the slate.

- **The product is Swing and Perps.** The front page sells them and every game row leads into them. The cross-venue view (positions, the price board) is the supporting act: it is where the index comes from and what Lock profit hedges.
- **Prices side by side.** Each result, spread and total is one row with each venue's price in a column and the cheapest marked, so a fan sees where to bet without opening three sites.
- **Mention markets come back later.** With `SHOW_MENTIONED=true` the words return (a Words tab, word trading, Mentioned positions). Off, nothing of Mentioned reaches the browser (`lib/model/hide.ts`).
- **Every sports market on Solana belongs here.** Don't cut a venue to simplify.
- **Swing and Perps (devnet preview).** Each game also has a Swing page (5-minute Up or Down windows on the Momentum line, the Polymarket way, except that a window ending within 0.05 of its start is a tie and pays 50¢ a share to both sides) and a Perps page (Phoenix's trade screen on win chance, with event triggers, the scenario ticket, the goal guard and Lock profit). Live, both trade on Momentum's own programs on Solana devnet (`contracts/`, `contracts/deployments.md`) in gUSDC, a test dollar, and say so. A fan deposits once into one trading account and trades everything from it; decided Swing windows pay back into it on their own, one-tap covers every order, and Kora pays every fee, so nobody needs SOL. The bot (`pnpm bot`) runs the oracle, the keeper and the house that quotes against every trade. A replay runs them on a browser simulation of the same rules.
- **Trading is secondary to seeing.** Polymarket's markets (through Jupiter) and, when on, Mentioned's paid Yes/No words trade in the app; World and Kalshi link out to their own sites.
- **Unknown figures are never guessed.** A position whose cost or price a source can't give is left out of the totals and the screen says so. A source that is down is named. Play tokens are never added to dollars.

Built for the Solana Perps and Prediction Markets hackathon (closes **2026-12-08 21:00 UTC**; judging partners include World and Solflare).

## 2. Run it

Node 22+, pnpm. Port 3100.

```bash
pnpm install
pnpm dev
```

No keys and no `.env.local` are needed. The first load reads World's markets from Solana (about a minute on the public endpoint) and caches them in `.cache/`.

| Command | What it does |
|---|---|
| `pnpm dev` / `pnpm build` / `pnpm start` | Next on port 3100 (`output: 'standalone'`) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | 88 tests: World, matching, replay, routes, Jupiter trading, the price board, Swing and Perps, the devnet coder and accounts, rendering every screen and the landing page |
| `pnpm chain:setup` | Initialises the devnet programs once (safe to run again): configs, the bot's keys in `~/.config/gameday`, the house and backstop accounts. Done 2026-12-03 |
| `pnpm chain:mint <wallet> [dollars]` | Mints gUSDC to a wallet (default $10,000) and sends 0.5 devnet SOL if it has none |
| `pnpm bot` | The oracle, keeper and house (`bot/index.ts`). Keep it running for Swing and Perps to trade; status on port 3101 |
| `pnpm kora` | Kora, the fee payer (kora-cli 2.0.5, `cargo install kora-cli --version 2.0.5`), on port 3102 with the relayer key from `~/.config/gameday`. Keep it running beside the bot; the app reaches it through `/api/relay` |
| `pnpm chain:check <wallet> <game-id>` | Simulates, without signing and with Kora's fee payer, what that wallet would send: the one-tap grant, a deposit with a Perps buy, and Perps and Swing orders signed by the wallet and by its session key (reads only) |
| `pnpm goal:drill <game-id>` | Times the goal path on devnet: a fresh wallet places "if the home side scores, long 50", the bot is told of a pretend goal, and it prints when the play and the fill landed and at what price. The game's devnet score moves for good: use a spare game (`nfl-2026-12-13-chi-mia` is the drill game) |
| `pnpm kora:smoke <game-id>` | Trades through Kora as a fresh wallet with no SOL: faucet into a new account, a Perps buy, a Swing buy and sale (`HOLD=1` keeps the shares to watch the payout) |
| `pnpm chain:smoke <game-id>` | Trades once as a fresh wallet against the running bot (deposit, Perps buy and close, TP, Swing buy) |
| `pnpm check:live [wallet] [game-id]` | Runs the live hub once against the real APIs and prints what it matched (reads only) |
| `pnpm record <game-id> [wallet] [out.json]` | Records a real game into a replay fixture (Ctrl-C writes it) |
| `pnpm replay:real` | Rebuilds `fixtures/replay-nba-min-okc.json` from a real finished game |
| `pnpm fixture` | Rebuilds the scripted demo `fixtures/replay-nfl-kc-buf.json` |

There is no ESLint config; verify with `pnpm typecheck` and `pnpm test`.

### Environment (`.env.example` has the same list)

| Var | Default | Meaning |
|---|---|---|
| `DATA_MODE` | `live` | `live` real data and real trades, `replay` the recorded game with paper trades, `mock` the fixture frozen |
| `LIVE_LEAGUES` | `nfl,epl` | Leagues on the slate. `nba` and `nhl` still parse but are off |
| `MENTIONED_API_URL` | `https://www.mentioned.market` | Mentioned deployment. Must match the cluster below |
| `NEXT_PUBLIC_MENTIONED_CLUSTER` | `mainnet` | Build-time. Picks the program id and USDC mint in `lib/amm/config.ts` |
| `MENTIONED_API_KEY` | unset | Key for Mentioned's live feed (transcript + word locks). Unset: locks come from chain state |
| `SOLANA_RPC_URL` | public mainnet | World reads. The public endpoint is enough for one person, not for a crowd |
| `JUP_API_KEY` | unset | Jupiter Prediction. Keyless is 30 requests a minute. Polymarket trading needs it |
| `JUP_API_URL` | `https://api.jup.ag/prediction/v1` | |
| `SHOW_KALSHI` | `true` | Kalshi's public prices beside the others (no key; not on Solana, so read only) |
| `SHOW_MENTIONED` | `false` | Mentioned's words, word trading and positions. Off: none of it is polled or sent |
| `SHOW_ESPN` / `SHOW_NEWS` | `true` | Unlicensed public feeds, fine for a demo; `false` runs without them |
| `DEMO_WALLET` | unset | Wallet shown to visitors who haven't connected or pasted one |
| `REPLAY_FIXTURE` | `replay-nba-min-okc.json` | Which fixture replay mode plays |
| `PUBLIC_ORIGIN` | unset | Only behind a proxy that rewrites Host; used by the same-origin check |
| `SITE_HOST` | unset | The landing site's host(s), comma separated (e.g. `momentum.xyz,www.momentum.xyz`). There `/` serves the landing page and `/game/*` and `/positions` redirect to the app. Unset: `/` is the app |
| `NEXT_PUBLIC_APP_URL` | `/` | Build-time. Where the landing page's Open app links go (e.g. `https://app.momentum.xyz`) |
| `NEXT_PUBLIC_CHAIN` | `on` | Build-time. `off` runs Swing and Perps on the browser simulation even live |
| `NEXT_PUBLIC_DEVNET_RPC_URL` | OnFinality's and Solana's free devnet endpoints | The browser's devnet RPC, one URL or several comma-separated. Requests are paced per endpoint (`Rpc` in `lib/chain/send.ts`) and a 429 rests that endpoint and moves to the next. Each free one allows about 10 requests a second per IP |
| `DEVNET_RPC_URL` | the same two, Solana's first | The bot's and scripts' devnet RPC, one URL or several comma-separated |
| `KORA_URL`, `KORA_API_KEY` | `http://127.0.0.1:3102`, unset | Where `/api/relay` reaches Kora, and the key it sends as `x-api-key` (set it in Kora's env too). Kora down: each signer pays its own fee |
| `KORA_PORT`, `KORA_RPC_URL` | 3102, the bot's first devnet RPC | `pnpm kora`'s port and its one devnet RPC |
| `GAMEDAY_KEY_ORACLE`, `_KEEPER`, `_HOUSE`, `_RELAYER`, `ADMIN_KEY` | unset | On a host (Railway): each key as the JSON array from its file. A variable wins over `~/.config/gameday/<role>.json` (and `~/.config/solana/id.json` for the admin). A key in neither is an error; only `pnpm chain:setup` makes new ones. Deploying the bot and Kora: `deploy/README.md` |
| `BOT_DRILL` | unset | `1` turns on the bot's `/drill` endpoint for `pnpm goal:drill`. Never in production |
| `BOT_GAMES`, `BOT_LEAD_MIN`, `BOT_MAX_GAMES` | unset, 120, 3 | Which games the bot runs: the listed ids, else live ones and those starting within the lead, soonest first |
| `SWING_RESULTS`, `SWING_LEAD_MIN` | `share`, 15 | Which Feeds get new Swing windows (`share`, the Momentum line; `home`, `away`, `draw` still work), and from how long before kickoff (each window costs the keeper about 0.034 SOL of rent). Windows already open on any Feed are still resolved and paid |

## 3. Architecture

```
 sources (HTTP / Solana)          server process                         browser
 ┌───────────────────┐   poll   ┌────────────────────────┐   SSE    ┌──────────────────┐
 │ Mentioned API     │ ───────▶ │ LiveHub (lib/server/   │ ───────▶ │ LiveProvider     │
 │ Jupiter (Polymkt) │          │ live.ts): one poller   │  full    │ (lib/client/     │
 │ Solana RPC (World)│          │ per source, shared by  │  state,  │ live.tsx)        │
 │ ESPN, Google News │          │ every viewer, only     │  then    │   useLive()      │
 │ Kalshi (optional) │          │ while someone watches  │  diffs   │   pages          │
 └───────────────────┘          ├────────────────────────┤          └────────┬─────────┘
                                │ ReplayStore: one engine│                   │ sign in, trade
                                │ per tab (replay mode)  │                   ▼
                                └────────────────────────┘   /api/mentioned/* proxies to Mentioned
```

- **`lib/server/hub.ts`** holds one `LiveHub` and one `ReplayStore` on `globalThis` (hot reloads don't start a second set of pollers). `attach(viewer)` connects a viewer to whichever source applies.
- **`lib/server/live.ts`** (the big one, ~1,300 lines). Pollers are `Loop`s that run only while at least one holder wants them, and linger 20s after the last leaves.
  - Slate (always, while anyone is connected): Jupiter games 45s with a key / 120s without, Mentioned lists 10s and other products 20s, World catalog 30s, scores and boards 10s, Kalshi 30s if on.
  - Per watched game: Mentioned 3s, Polymarket 10s, detail 8s (3s while live in the bot, for the goal path), social 12s, history 30s, World 45s, news 300s. In the bot, the goal path adds its own 2s reads for live games (below).
  - Per watched wallet: positions from each venue, P&L sampled every 10s. `nudgeWallet` re-polls right after a trade.
  - `records(gameId, wallet)` composes caches into one viewer's `Records`.
- **`app/api/stream`** is one SSE stream per open page: full state first, then only what changed (`lib/model/diff.ts`), ticking every 250ms with a 20s heartbeat. Capped at 400 streams per process and 15 per IP. Query: `sid` (required), `game`, `wallet`, `view=1` (read-only wallet), `replay=1`.
- **`lib/model/types.ts`** is the contract between server and browser: `Game` (with `odds`, each venue's winner prices from the slate), `Market`, `UnifiedPosition`, `FeedEvent`, `SeriesPart`, `WordState`, `GameInfo`, `WordIntel`, `Records`, `ViewState`, `Meta` (with `venues`, the venues this deployment shows). Client-safe.
- **`lib/server/hub.ts`** passes every viewer's records through `withoutVenues` (`lib/model/hide.ts`), so a venue that is off is gone from markets, positions, feed and lines whatever produced them, live or replay.
- **Pure model code** (`lib/model`): `board` (the price board: one row per bet, one column per venue; a spread or total stated the other way round is turned around, half lines only), `odds` (winner prices per venue, cheapest per result), `exposure` (staked, worth, P&L; worth is never shown as profit), `diff`, `series` (price lines in 20-point slices so a new point resends one slice), `markers` (biggest moves paired with the play at that moment: timing, not proof of cause), `moves` (when a price change is worth saying), `needs` ("if it ended now", only what the score or words decide), `compare` (same bet across venues, only when side and line are stated exactly), `affects` (which feed events touch the wallet), `words`, `format`.
- **`lib/server/extras.ts`** builds the per-game feed: scores, plays, price moves, trades, headlines, injuries, words.

### Pages

| Route | What it is |
|---|---|
| `/landing` | The landing page (`components/landing`), and `/` on `SITE_HOST`. It always opens at the top (manual scroll restoration) and leads with trading the swing. The first screen is the headline (Trade the momentum, one line, with the punch line under it) over a simulated game's win chance streaming full width on a canvas (`tape.ts`: plays such as TOUCHDOWN or SACK jump it), with Call the next five seconds: tap Up or Down, a price to beat is drawn, and after five seconds it says whether you called it and offers the app. Then "A new kind of market": outcome markets against momentum markets, row by row, on why momentum when outcome markets can already be sold mid-game (what a 40 to 45 swing pays: +12% held, +82% on a Swing call at 55¢, +62% at 5x; one market a game against one every five minutes; settling at full time or as you go; a blowout; leverage), under "Prediction markets pay you for who wins. Momentum markets pay you for every swing." on one line. Then one section each for Swing ($10 on Up at 55¢ pays $18.18), Perps ($100 long at 5x from 62¢ to 70¢, +$64.52), On a play (closed at 74¢ on a touchdown, +$96.77) and Lock profit (the $44.80 worked example): a huge headline beside a screen from the app, facing straight, playing its example while on screen. Then one line on the index (the middle of World, Polymarket and Kalshi), and the close: the headline and call to action beside the one piece of three.js (`balls.ts`, its own chunk), an American football throwing a spiral and a soccer ball rolling, spinning harder when the page is scrolled fast. Its own layout: no live stream, no app nav |
| `/` | The pitch across the full width: "A new kind of market" with the venues it's priced by, the headline on one line with the punch line centred under it (one line from small tablets up), then the market to trade now (`pickMarket`: live and priced first) as one card with one idea: who has the momentum, the two sides of the line out of 100 (`useMomentum`: each venue's `shareOf`, then the middle) as big numbers over a tug-of-war bar, then "Who gains in the next five minutes?" with a button per team into Swing, the window's clock, and "Or ride it at 5x" into Perps. Then Markets: every game in tabs with its index and Swing and Perps buttons (a row opens Perps). Then three cards, Swing, Perps and Lock profit; Lock profit carries the wallet's profit on other venues, or "Add wallet" |
| `/game/[id]` | One game: score and venue links, then the price board (Result, Spread, Total) with the picked row's price line. Your bets (profit, each bet and what it needs, Sell) and the latest plays sit in the card on the right; Plays, All markets and Info are tabs under the board |
| `/game/[id]/swing` | Swing, on the Momentum line (one number per game, no result to pick): the window as one question ("Who gains by 11:15?") with the clock, who is ahead of the start in words ("Spurs ahead", "No change yet") and the line against its start; the buy box (a team to back, an amount, what a win pays, Cash out for shares held, the rules behind "How Swing works"; in the last 30 s of a window a buy goes into the next one and says so); your windows, who gained in the last ten, and each venue's line |
| `/game/[id]/perps` | Perps, in two layouts (Basic by default; the choice is kept in `localStorage`). **Basic:** Up or Down, an amount, a leverage (1, 2, 3 or 5x) and when to go in (now, or if either team scores: an event trigger), with what each cent is worth, where it is closed out and what each team scoring next does to it; your trades in words with Close and "Close it if they score"; Lock profit. **Pro:** market bar (mark, index, funding, Feed state), chart with entry, liquidation, TP and SL lines and scoring plays pinned, the house book, the order form (market, limit, "On a play" event triggers, TP/SL, reduce and post only, the scenario ticket), account health, positions, orders, triggers, fills, and Lock profit |
| `/positions` | Everything the wallet holds, grouped by game, filtered by source |

The app's pages sit in the `(app)` route group, whose layout adds the live stream (`LiveProvider`), the nav, the replay bar and alerts; the root layout is only the html, the font and the colours, so the landing page in `(site)` loads none of it.

Game ids are `league-ETdate-away-home`, e.g. `nfl-2026-12-06-kc-buf`.

`app/(app)/game/[id]/layout.tsx` wraps all three game pages in one `GameView`: `GameProvider` and `ExchangeProvider` (`components/trade/exchange.tsx`), so moving between Overview, Swing and Perps keeps the data and the trading account.

### Swing and Perps on devnet

- **The Momentum line** (the share, `lib/sim/feed.ts`): one number per game for Swing, the home side's win chance plus half the draw, out of 100. Each venue's own line comes from its prices scaled to add up to one (`shareOf`), and the Feed is the median of those, with the same TWAP, goal guard and halts as a result's Feed. It settles at 1 on a home win, 0.5 on a draw and 0 on an away win. On chain it is a fourth Feed per game (outcome 3) with Swing windows and no Perps market; Perps still trades the results, and Lock profit hedges them, because a bet on one result can't be hedged exactly on the line in soccer.
- **The programs** (`contracts/`): gUSDC, the Feed, Swing and Perps, deployed and initialised on devnet (`contracts/deployments.md`). `lib/chain` is their client, shared by the browser, the bot and the scripts: `codec.ts` (Borsh from the IDLs in `contracts/idl`), `programs.ts` (ids, PDAs, an instruction builder that fills in fixed accounts and PDAs), `accounts.ts` (account decoders, the order book layout, Perps depth from resting orders plus splines), `send.ts` (RPC, simulate, sign, send, confirm), `game.ts` (one game's accounts read in two batched calls, and every trader instruction), `view.ts` (chain state in the shapes the screens draw).
- **The browser** (`components/trade/exchange.tsx`): live, it reads the game from devnet every 4 s (one read at a time) and lays the on-chain Feed over the venues' line; every action (`components/trade/chainActions.ts`) is one transaction. The Perps program keeps an instruction's fills in a 32 KB heap, so a market order is split into up to 8 `place_order` instructions of at most 30 matches each (`takeIxs`), still one transaction; it fills only what the book holds within the band (20¢ either side of the index), and the toast says how much filled. **One account.** Everything trades from the wallet's trading account, the Perps cross account (`["trader", wallet, 0, 0]`; Lock profit uses isolated subaccounts 1 to 4, opened by `create_isolated`). Swing buys and sells with `place_order_acct`, which pays from the account and back into it by CPI (`perps.swing_pay`, `perps.deposit_to`, signed by the window's PDA); the shares stay in the program (the window's `SwingBalance`). When a window is decided the bot calls `settle` for every holder and the payout lands in the account; Now on a row settles it at once if the bot is slow. Shares from an older wallet-paid trade are still redeemed to the wallet. The funds sheet (`components/trade/Funds.tsx`, from the top bar's Balance or Deposit, or the account card) moves gUSDC between the wallet and the account and puts the faucet's test dollars (1,000 gUSDC a day) straight into the account in one approval.
- **Gasless** (`kora/`, `app/api/relay`): every transaction's fee payer is Kora's relayer key. The browser asks `/api/relay` for the fee payer, builds and signs as the wallet or the session key, and posts it; the route hands it to Kora, which simulates it, checks it touches only the system, token, ATA and compute-budget programs and Momentum's four (inner instructions too), adds its signature and sends it. Kora also pays the rent of the accounts trading opens (a trading account, a Swing balance, a token account), capped at 0.06 SOL a transaction; Kora 2.0.5 can't yet limit account creation to our programs' CPIs. With Kora down the signer pays its own fee, so the wallet signs in place of the session key.
- **The goal path** (`lib/server/goals.ts`, on only in the bot's hub): for each watched game that is live, ESPN's scoreboard, ESPN's play-by-play, Jupiter's scores, Kalshi's winner markets and Polymarket's winner midpoints (its CLOB, no key) are read every 2 to 3 s, each on its own rate lane. The first source to show a new score wins, with no second source asked: the hub puts it on the game's feed at once (so the Feed's goal guard sees it) and the bot sends, to every RPC endpoint at once, one transaction per Feed with the `play` and the event triggers it sets off, which fill against the house's pre-goal quotes (`docs/contracts.md` §6.6). A winner price moving 8¢ between two reads halts the Feeds for 20 s. `pnpm goal:drill` timed it on devnet: on chain 0.5 s after the goal was seen, filled 0.9 s after. The rest is the sources' own delay, which isn't measured yet.
- **The bot** (`bot/index.ts`, `docs/contracts.md` §8.8): runs the `LiveHub` in-process and `lib/sim/feed.ts` on its records, so it publishes the Feed the page computes. It creates each game's Feeds, Perps markets (with their book accounts) and Swing windows, publishes prices, plays, halts and the final result, quotes every Perps market through the house's spline (`lib/sim/house.ts`) and every Swing window with two orders, records and resolves windows, pays out every decided window into the holders' accounts (`settle`, four to a transaction; the house claims its own fills to its wallet), and cranks funding, fires triggers (event triggers also with their play, above), liquidates and settles. Its status (port 3101) shows each goal's timings and each source's last read; with `BOT_DRILL=1`, `POST /drill?game=&side=` there plays a pretend goal (off by default: it moves a game's score on chain for good). Without it the pages say the market isn't open on devnet yet.
- **A replay** runs the same pages on the simulation: `lib/sim/feed.ts` (median, TWAP, goal guard, halts, plays), `lib/sim/house.ts` and `lib/sim/book.ts` (the house's book, leaning against the one trader), `lib/sim/exchange.ts` (both programs and the keeper as pure functions over an account in `localStorage` per wallet, game and mode; a seek backwards starts it again). Windows are 20 s and the TWAP 4 s there.
- `lib/model/hedge.ts` (Lock profit) and `lib/model/scenario.ts` (scenario ticket) are client-safe and used by both.
- Details: `docs/contracts.md` §8.8 (the bot as built), §11 (one-tap), §12 (the simulation).

### Design

**Brand.** The name is Momentum Markets, sold as a new market type (momentum markets, set against outcome markets: you trade every swing, not who wins), and the tagline is **Trade the momentum**: the home page's headline (always one line; its size follows the column through a container query), the tab title and the recap image. In the headline the word "momentum" launches in leaning forward and blurred, then holds a breathing volt glow with a bright band sweeping through it (`momentum-word` in `app/globals.css`; still under reduced motion). The mark (`Wordmark`) is an M drawn as a price line whose second peak is higher, in volt on black: with no tile wherever it sits on the dark page (`public/momentum-icon.svg`: the wordmark, the recap image), on a black rounded tile where the background may be light (`app/icon.svg`, the tab icon, and `public/momentum-app-icon.svg`, alert notifications); the wordmark (`components/brand.tsx`) is "MOMENTUM MARKETS" in Big Shoulders, MARKETS in grey; the app's top bar drops MARKETS on phones (`short`). The punch line under the headline is "Don’t bet on the final score. Trade every swing of the game." (26.36em in Archivo 500). Storage keys, the session cookie, the bot's key folder and the Rust crate still say `gameday`: renaming them would sign everyone out and break the devnet setup, so they stay. The screens don't say "devnet"; the docs and code do.

**Look.** One dark design, a night-game screen, and flat: no gradients, no glows and no background washes (the headline's word is the one glow). A near-black page (`#0A0A0A`), dark cards with hairline edges, one volt (`#D4FF3A`, black text on it) for the main action, a big number with a small grey label under it, a row of figures with no boxes, and large grey text tabs with the picked one in ink. **Type:** Archivo (`app/fonts`) for everything you read, with tabular figures so prices line up; Big Shoulders, a condensed stadium-signage face, in uppercase for headlines and the wordmark only (`font-display`), never for numbers, since its figures are proportional. One-line headlines are sized by container query from their measured width (Trade the momentum is 8.26em at weight 800).

- Every colour is a token in `app/globals.css` (`page`, `surface`, `raised`, `ink`, `second`, `muted`, `dim`, `line`, `track`, `faint`, `tint`, `accent`, `on-accent`, `up`, `down`, `yes`, `no`, `warn`). Components use the tokens, never a raw hex: a wash over a card is `bg-tint/[0.04]`, an empty bar `bg-track`, a chart stroke `var(--color-accent)`. The recap image (`components/Recap.tsx`) is the one exception, since a canvas can't read CSS, and copies the values.
- `components/screens/data.tsx` (`GameProvider`, `useGame`) computes every figure for a game once; `home.tsx` (`useHome`) does the same for the home page. `GameScreen.tsx` and `HomeScreen.tsx` draw them. (macOS paths ignore case, so a screen file can't share a name with a data file.)
- First look stays light: the home page shows one thing to do (trade the market beside the pitch) and one list; a game page leads with the score, the prices and your bets, and everything else is a tab under them.
- `components/screens/charts.tsx` draws the line with the plays that moved it pinned on as chips (timing, not proof of cause).
- A Polymarket price on the board opens the Jupiter trade sheet; a World or Kalshi price opens that venue. The cheapest price for a bet is in volt.
- The top bar shows **Balance** (the trading accounts: collateral plus open P&L at each Feed price) and **Deposit**, both opening the funds sheet, left of the wallet, live mode only (`useBalances` in `lib/client/chain.ts`, every 12 s and after each trade).
- **No pills for choices.** A pick between a few options (the game's pages, the result to trade, the window, the amount, the leverage) is a row of words or figures with the picked one in ink and a bar under it (`Choice` and `ResultPicker` in `components/trade/parts.tsx`); a row action (Close, Cancel, Collect) is underlined text (`textAction`). Boxes are kept for the main buttons and the Up and Down tiles.
- Visual rules: volt is the main action. Green and red mean up and down, and Yes and No; amber means waiting (a halted Feed, a fired trigger). Nothing else is coloured. `pill-on` (the picked choice) is inverted, light on dark. The surfaces (`puff`, `flat`, `well`, `pill`, `pill-on`, `pill-accent`, `pill-yes`, `pill-no`) are utilities in `app/globals.css`.

## 4. Sources

| Source | Markets and prices | Positions | Trading | File |
|---|---|---|---|---|
| Mentioned | Public API: paid Yes/No, paid most-said, free markets | Public API by wallet | Paid Yes/No words in the app; the rest link out | `lib/adapters/mentioned.ts` |
| World | Solana: market accounts, Token-2022 metadata names, last on-chain trade | Solana: token balances; cost from the wallet's own trades | Link to World | `lib/adapters/world.ts` |
| Polymarket | Jupiter Prediction API; minute history from Polymarket's public CLOB | Jupiter | In the app through Jupiter: buy, and sell a whole position (§6) | `jupiter.ts`, `polymarket.ts` |
| Kalshi | Public API (series `KX{NFL,EPL}{GAME,SPREAD,TOTAL}`); side and line read from `yes_sub_title` and `floor_strike` | None | Link | `kalshi.ts` |
| Scores, plays, odds, TV, injuries, win chance | Jupiter scores, ESPN for the rest | | | `espn.ts` |
| News | Google News RSS, kept only when the title names a team or the word | | | `news.ts` |

Every adapter validates every response with zod and fails soft: a source that is down is reported in `SourceStatus`, never crashes the page.

### Mentioned

- **Public reads** (no key): `/api/paid-markets/list`, `/api/paid-markets/market/[id]` (raw account bytes, decoded here with the program's layout), `/api/paid-markets/chart`, `/api/paid-markets/trades`, `/api/paid-markets/user-positions`, `/api/paid-majority/list`, `/api/paid-majority/my-positions`, `/api/paid-majority/recent-bets`, `/api/custom`, `/api/custom/[id]/trades`, `/api/custom/user-activity`, `/api/chat/event`, `/api/resolution-proof`, `/api/word-history` (past hit rate per word; missing where Mentioned doesn't serve it yet).
- **Keyed read:** `/api/live-feed?marketId=` with `MENTIONED_API_KEY` (mention counts, lock hits, transcript lines).
- **Paid markets lock at kickoff**, so buying a word mid-game only happens in replay.
- Market links: `/market/[id]` or `/paid/[slug]`, `/paidmajority/[id]`, `/free/[slug]`.

### World

- Native Solana (program `prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM`, settles in CASH). NFL/NBA winner, spread and total markets.
- Neither game date nor live price is on chain. Prices are the **last trade** and say so.
- **Matching:** a total names both teams, so that's the game. A winner or spread names one team and no date; World lists a game's two winner tokens together about 8 days ahead, so a pair listed then is tied to that game, labelled "matched by listing date" (`lib/matching/listed.ts`). Everything else goes under "By team", never as this game's market.
- Docs need an access code. Don't use its catalog proxy (it needs a faked origin header).
- **Trading.** A World buy or sell is built by DFlow's order server and co-signed by DFlow's key (`LanderCPY8…`, a required signer of DFlow's swap program `DF1ow4…`, which routes to World's makers JanusFI and BisonFI). So it can't be built here: it needs a DFlow production API key with World's routes (DFlow's open dev endpoint has none; Jupiter calls World's tokens "not tradable"). Only `split`/`merge` (a YES+NO pair for $1) are callable without anyone's signature, and winners are paid automatically. Until then World links out. (A frame was tried: World's sign-in doesn't work inside one.)

### Jupiter / Polymarket

- Keyless: 30 requests a minute. Blocks US and South Korean IPs.
- Scores are away-home for US leagues, home-away for soccer.
- Polymarket also lists some "what will the announcers say" NFL markets.
- Trading (beta API, needs the key): `POST /orders` builds an order as an unsigned transaction, `DELETE /positions/{pubkey}` builds the sale of a whole position, `POST /execute` takes the signed transaction with the build's `execution.context`, `GET /orders/status/{pubkey}` follows the fill. $5 minimum, paid in USDC. A sent order is filled afterwards by Jupiter's keepers, so it can be placed and not yet filled. Jupiter claims winning positions on its own within 24 hours, so there is no claim button.

## 5. Matching (`lib/matching`)

One `Game` per real game. Order of trust: a manual override in `config/match-overrides.json` (`{ "mentioned:<marketId>": "<game-id>" }`, also `maj:` and `free:`), then identifiers carrying both teams and the date, then rules (same league, both teams, start within 24h). Anything else stays under "Other positions". Team names from every venue resolve to our `code` through `resolveTeam()` in `teams.ts`.

## 6. Wallets, sign-in and trading

- **Wallets:** Solflare only, over Wallet Standard (`lib/client/wallet.ts`, `isSolflare`); with Solflare missing the picker links to its download. Sign-only: the wallet signs, the app broadcasts. A pasted address is a read-only view (`?wallet=`, "Copy link" shares it).
- **One-tap trading** (`lib/client/session.ts`, `OneTap` in `components/trade/parts.tsx`): one Solflare signature over a grant names a browser-held Ed25519 session key (WebCrypto, not extractable, in IndexedDB), its expiry and its per-order and total caps. Swing and Perps orders are then signed by the session key with no popup; off, or over a cap, each order asks Solflare. On devnet the grant is one transaction: `perps.delegate` hands the trading account's (and any Lock profit account's) trading authority to the session key, opening the account first if need be. Every order then needs no popup: Perps orders, cancels, triggers, Lock profit and Swing buys, sales and Now. The key can't withdraw. Kora pays its fees (without Kora it gets 0.02 SOL and the wallet signs). The owner can still trade alongside the key. The caps are checked in the browser. Only deposits and withdrawals ask Solflare (`docs/contracts.md` §11).
- **Sign-in:** the wallet signs a message, `POST /api/mentioned/session` forwards it to Mentioned's sign-in, and Mentioned's session token is kept in an **httpOnly cookie** (`gameday_session`) on this origin. The page never sees it.
- **Proxies** (all signed-in only, live mode only, same-origin for writes, per-IP limits):
  - `/api/mentioned/ticket`: the market account bytes and this wallet's spend per word, right before signing.
  - `/api/mentioned/attestations`: Mentioned's trading confirmation (GET status, POST agree).
  - `/api/mentioned/rpc`: Solana calls through Mentioned's trading RPC proxy, allowlisted to `getAccountInfo`, `getBalance`, `getTokenAccountBalance`, `getLatestBlockhash`, `simulateTransaction`, `sendTransaction`, `getSignatureStatuses`. Mentioned refuses an unattested trade there, so its rules apply unchanged.
- **A buy** (`lib/client/trade.ts`): fresh pool, limits ($0.50 minimum, $15 net per word and side), SOL for fees, quote (`lib/amm/quote.ts`), simulate, sign, send, confirm. A send that isn't seen to land is reported as "sent, not confirmed", never retried blindly.
- **Mentioned is buy only.** There is no sell for words in the app yet.
- **Polymarket through Jupiter** (`lib/client/jupiter.ts`, `components/JupTrade.tsx`): no sign-in, only the wallet's signature. "Review order" asks `/api/jupiter/order` for Jupiter's build and shows its contracts, cost, fees and fill limit; the next tap signs it and sends it through `/api/jupiter/execute`, then `/api/jupiter/status` is polled for 30s. A build older than 40s is rebuilt and shown again before signing. A position is sold (whole) from its row, only by the connected wallet that holds it. The three routes are live mode only, same-origin for writes, limited per IP, and refuse US and South Korean visitors by the host's country header (`x-vercel-ip-country` or `cf-ipcountry`; with neither, as locally, the country is unknown and allowed).
- **`lib/amm`** mirrors Mentioned's Yes/No program: `math.ts` (fixed-point LMSR, byte for byte), `sdk.ts` (account decode, PDAs, buy instruction), `config.ts` (program id, USDC mint, limits). `lib/client/attestationCopy.ts` is Mentioned's trading confirmation word for word, because Mentioned records which version a wallet agreed to. **If Mentioned changes its program maths, limits or confirmation text, these must change with it**; nothing checks that automatically here.
- **Replay** trades are paper only (`/api/replay/trade`): no wallet, no chain, no money.

## 7. Replay

`lib/replay/engine.ts` plays a fixture deterministically: the state at time t depends only on the fixture, t and the paper trades before t; seeking rebuilds from the start. `lib/server/replay.ts` gives each tab its own engine, moved by wall clock only while that tab is connected. Live mode offers the replay from the front page ("See it on a real game").

- `replay-nba-min-okc.json`: real game (Timberwolves at Thunder, 2026-11-25): ESPN plays, Polymarket minute prices, Mentioned's market, trades, outcomes and proof quotes. Only the paper positions are invented, and labelled.
- `replay-nfl-kc-buf.json`: scripted demo, labelled as scripted.

## 8. Security and limits

- No keys in the browser. Every outside call is server-side; Mentioned's session lives in an httpOnly cookie.
- State-changing routes require same-origin (`sameOrigin`, `PUBLIC_ORIGIN` behind a proxy). Fixed-window per-IP limits per route (`limited` in `lib/server/request.ts`). Request bodies are size-capped and zod-validated.
- Security headers in `next.config.ts` (no framing, nosniff, strict referrer).
- Sessions, caches and limits are **in memory: run one instance**.

## 9. Tests

`test/`: `world` (World decoding, fills, costs), `matching`, `replay`, `routes` (guards and validation), `jupiter` (the trading routes against a faked Jupiter), `feed`, `render` (every screen renders across the replay with no NaN or undefined, and shows the P&L, word labels and clock), `sim` (the Feed and goal guard, Swing fee and resolution, Perps margin, liquidation price and no liquidation while halted, event triggers, settlement, the Lock profit worked example, the scenario models, the house vault's quote rules, and the Swing and Perps pages across the replay), `chain` (the devnet addresses, the IDL coder, the order book and spline layout, chain state read into the screens' account).

## 10. Known gaps and next steps

1. **The real replay is an NBA game.** Momentum Markets is NFL and soccer, so record a real NFL game that has Mentioned words (`pnpm record <game-id>`) and make it the default `REPLAY_FIXTURE`.
2. **More soccer.** Only the Premier League is wired. Another competition needs a team table, ESPN and Jupiter mappings, and the `=== 'epl'` checks turned into one soccer test.
3. **More Jupiter trading.** Polymarket buys and whole-position sales work; not yet a partial sale, a manual claim (Jupiter claims within 24h anyway), paper Polymarket trades in a replay, or Kalshi (Jupiter's docs only name Polymarket). The country check trusts the host's edge header, so a deploy behind any other proxy must set one.
4. **World trading in the app** needs a DFlow production API key with World's routes, or World's own quote endpoint (§4). Until then World links out.
5. **Mentioned rate limits by IP**, and every viewer reaches Mentioned from this server's IP. Mentioned needs to limit this app's requests per wallet before more than a handful of people trade at once.
6. **Sells** for Mentioned words.
7. **Swing and win-chance perps** (built, tested and deployed to devnet; addresses in `contracts/deployments.md`): Anchor programs in `contracts/` for gUSDC (devnet dollar with an admin mint and a faucet), a Feed carrying the three-venue median, 5-minute Up/Down markets on it run the way Polymarket's crypto Up/Down markets are, and an order-book perps exchange on it run the way Phoenix's is. Spec in `docs/contracts.md`, build, tests and deploy in `contracts/README.md`. Initialised, traded on by the app live, and run by the bot (`pnpm bot`). Still to do: a session account on chain with the caps (`docs/contracts.md` §11; one-tap uses `delegate` today and checks caps in the browser), the rest of the risk ladder in the bot (`cancel_risky_orders`, `backstop`, `adl`, the covered-flag loop), the pages reading the bot's status ("Market maker offline"), Momentum positions on `/positions`, Kora 3's `create_account_only_via` (so the fee payer funds only our programs' accounts) and an API key in front of it, and a paid devnet RPC for more than a handful of viewers.
8. **Before a public launch:** a paid RPC, licensed scores, plays and news, a location check per venue, World's API for live prices and game dates, and permission to show World's, Polymarket's and Jupiter's marks.

## 11. Conventions

- TypeScript strict with `noUncheckedIndexedAccess`. `@/*` maps to the repo root.
- Files marked `SERVER-ONLY` never get imported by a `'use client'` file.
- Every outside response is validated with zod; an unknown value stays unknown (null), never a guess.
- Mobile first: every screen has to work on a phone (the bottom nav and replay bar sit above the safe area).
- No em dashes in copy, comments or docs.
