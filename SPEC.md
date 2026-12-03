# Gameday: spec

The working reference for this repo: what the product is, how it is built, what each source gives, and what is left to do. Keep it current when an architectural fact changes.

## 1. The product

**Gameday** lets fans trade the swing of an **NFL or soccer** game: **Swing**, five-minute Up or Down windows on a team's win chance, and **Perps**, up to 5x on that win chance, both priced on the median of **World**, **Polymarket** (through Jupiter) and **Kalshi**. Around them sits the cross-venue view it grew from: every position a Solana wallet holds on the game, each venue's price side by side, and the score, plays and news. Bets held elsewhere can be locked in with a perps hedge (Lock profit). **Mentioned** word markets are built in but hidden for now (`SHOW_MENTIONED`). It answers Solana's "Game-Day Mode for Prediction Markets" request for startups: one place to see all your open bets, follow the games, and find markets next to the ones you hold.

- **NFL and soccer only.** The slate is NFL and the Premier League. NBA and NHL teams stay in `lib/matching/teams.ts` so World's names resolve to the right league ("FLA Panthers" is hockey), but those games are not on the slate.

- **The product is Swing and Perps.** The front page sells them and every game row leads into them. The cross-venue view (positions, the price board) is the supporting act: it is where the index comes from and what Lock profit hedges.
- **Prices side by side.** Each result, spread and total is one row with each venue's price in a column and the cheapest marked, so a fan sees where to bet without opening three sites.
- **Mention markets come back later.** With `SHOW_MENTIONED=true` the words return (a Words tab, word trading, Mentioned positions). Off, nothing of Mentioned reaches the browser (`lib/model/hide.ts`).
- **Every sports market on Solana belongs here.** Don't cut a venue to simplify.
- **Swing and Perps (devnet preview).** Each game also has a Swing page (5-minute Up or Down windows on a team's win chance, the Polymarket way) and a Perps page (Phoenix's trade screen on win chance, with event triggers, the scenario ticket, the goal guard and Lock profit). Both run on a browser simulation of `docs/contracts.md` until the programs deploy, on test USDC, and say so.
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
| `pnpm test` | 80 tests: World, matching, replay, routes, Jupiter trading, the price board, Swing and Perps, rendering every screen |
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
  - Per watched game: Mentioned 3s, Polymarket 10s, detail 8s, social 12s, history 30s, World 45s, news 300s.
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
| `/` | The pitch for Swing and Perps with the market to trade now beside it (`pickMarket`: live and priced first): each result's index (median of the venues, `indexPrice` in `lib/model/odds.ts`), the Swing window's clock, Up/Down and Long/Short. Then Markets: every game in tabs with its index and Swing and Perps buttons (a row opens Perps). Then three cards, Swing, Perps and Lock profit; Lock profit carries the wallet's profit on other venues, or "Add wallet" |
| `/game/[id]` | One game: score and venue links, then the price board (Result, Spread, Total) with the picked row's price line. Your bets (profit, each bet and what it needs, Sell) and the latest plays sit in the card on the right; Plays, All markets and Info are tabs under the board |
| `/game/[id]/swing` | Swing: the live 5-minute window (price to beat, live price, countdown, Up and Down), the next window, past windows, the buy box and your windows |
| `/game/[id]/perps` | Perps: market bar (mark, index, funding, Feed state), chart with entry, liquidation, TP and SL lines and scoring plays pinned, the house book, the order form (market, limit, "On a play" event triggers, TP/SL, reduce and post only, the scenario ticket), account health, positions, orders, triggers, fills, and Lock profit |
| `/positions` | Everything the wallet holds, grouped by game, filtered by source |

Game ids are `league-ETdate-away-home`, e.g. `nfl-2026-12-06-kc-buf`.

`app/game/[id]/layout.tsx` wraps all three game pages in one `GameView`: `GameProvider` and `ExchangeProvider` (`components/trade/exchange.tsx`), so moving between Overview, Swing and Perps keeps the data and the trading account.

### Swing and Perps, before the programs deploy

- `lib/sim/feed.ts`: the Feed as the oracle will publish it, worked out from the venues' price lines in the stream: median, TWAP, goal guard, halting past 8¢ apart, plays. A pure function of the records and the time, so a replay seek gives the same Feed.
- `lib/sim/house.ts`: the house vault's quote rules (`docs/contracts.md` §8.3, §8.4), the same function the bot will run; the house's position is the opposite of the trader's, so the book leans and thins as they trade. `lib/sim/book.ts` lays the spline out as levels. `lib/sim/exchange.ts`: both programs and the keeper as pure functions over an account object (Swing windows and payouts, Phoenix margin, tiers, funding, fees, TP/SL, liquidation, event triggers, covered accounts, settlement).
- `lib/model/hedge.ts` (Lock profit) and `lib/model/scenario.ts` (scenario ticket) are client-safe and stay when the programs arrive.
- The account lives in `localStorage` per wallet, game and mode; a replay sought backwards starts it again. Test USDC comes from a faucet button. In a replay windows are 20 s and the TWAP 4 s.
- Details and what replaces the simulation: `docs/contracts.md` §11 and §12.

### Design

One light design, modelled on people.fun's profile page: a pale grey page (`#F4F4F6`), white cards with hairline edges, one glossy blue for the main action, a big number with a small grey label under it, a row of figures with no boxes, and large grey text tabs with the picked one in ink. Inter is the type.

- `components/screens/data.tsx` (`GameProvider`, `useGame`) computes every figure for a game once; `home.tsx` (`useHome`) does the same for the home page. `GameScreen.tsx` and `HomeScreen.tsx` draw them. (macOS paths ignore case, so a screen file can't share a name with a data file.)
- First look stays light: the home page shows one thing to do (trade the market beside the pitch) and one list; a game page leads with the score, the prices and your bets, and everything else is a tab under them.
- `components/screens/charts.tsx` draws the line with the plays that moved it pinned on as chips (timing, not proof of cause).
- A Polymarket price on the board opens the Jupiter trade sheet; a World or Kalshi price opens that venue. The cheapest price for a bet is in blue.
- Visual rules: blue is the main action. Green and red mean up and down, and Yes and No. Nothing else is coloured. The surfaces (`puff`, `flat`, `well`, `pill`, `pill-on`, `pill-accent`, `pill-yes`, `pill-no`) are utilities in `app/globals.css`.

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
- **One-tap trading** (`lib/client/session.ts`, `OneTap` in `components/trade/parts.tsx`): one Solflare signature over a grant names a browser-held Ed25519 session key (WebCrypto, not extractable, in IndexedDB), its expiry and its per-order and total caps. Swing and Perps orders are then signed by the session key with no popup; off, or over a cap, each order asks Solflare. On chain this becomes `create_session` plus the deposit (`docs/contracts.md` §11).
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

`test/`: `world` (World decoding, fills, costs), `matching`, `replay`, `routes` (guards and validation), `jupiter` (the trading routes against a faked Jupiter), `feed`, `render` (every screen renders across the replay with no NaN or undefined, and shows the P&L, word labels and clock), `sim` (the Feed and goal guard, Swing fee and resolution, Perps margin, liquidation price and no liquidation while halted, event triggers, settlement, the Lock profit worked example, the scenario models, the house vault's quote rules, and the Swing and Perps pages across the replay).

## 10. Known gaps and next steps

1. **The real replay is an NBA game.** Gameday is NFL and soccer, so record a real NFL game that has Mentioned words (`pnpm record <game-id>`) and make it the default `REPLAY_FIXTURE`.
2. **More soccer.** Only the Premier League is wired. Another competition needs a team table, ESPN and Jupiter mappings, and the `=== 'epl'` checks turned into one soccer test.
3. **More Jupiter trading.** Polymarket buys and whole-position sales work; not yet a partial sale, a manual claim (Jupiter claims within 24h anyway), paper Polymarket trades in a replay, or Kalshi (Jupiter's docs only name Polymarket). The country check trusts the host's edge header, so a deploy behind any other proxy must set one.
4. **World trading in the app** needs a DFlow production API key with World's routes, or World's own quote endpoint (§4). Until then World links out.
5. **Mentioned rate limits by IP**, and every viewer reaches Mentioned from this server's IP. Mentioned needs to limit this app's requests per wallet before more than a handful of people trade at once.
6. **Sells** for Mentioned words.
7. **Swing and win-chance perps** (built, tested and deployed to devnet; addresses in `contracts/deployments.md`): Anchor programs in `contracts/` for gUSDC (devnet dollar with an admin mint and a faucet), a Feed carrying the three-venue median, 5-minute Up/Down markets on it run the way Polymarket's crypto Up/Down markets are, and an order-book perps exchange on it run the way Phoenix's is. Spec in `docs/contracts.md`, build, tests and deploy in `contracts/README.md`. The app's Swing and Perps pages are built on a browser simulation of the same rules (`lib/sim`). Still to write: the bot (oracle, keeper and house vault in one process, `pnpm bot`, specified in `docs/contracts.md` §8), swapping `lib/sim` for the programs' instructions, session keys on chain (`docs/contracts.md` §11), and initialising the deployed programs.
8. **Before a public launch:** a paid RPC, licensed scores, plays and news, a location check per venue, World's API for live prices and game dates, and permission to show World's, Polymarket's and Jupiter's marks.

## 11. Conventions

- TypeScript strict with `noUncheckedIndexedAccess`. `@/*` maps to the repo root.
- Files marked `SERVER-ONLY` never get imported by a `'use client'` file.
- Every outside response is validated with zod; an unknown value stays unknown (null), never a guess.
- Mobile first: every screen has to work on a phone (the bottom nav and replay bar sit above the safe area).
- No em dashes in copy, comments or docs.
