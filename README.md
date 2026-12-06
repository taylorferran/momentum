# Momentum Markets

**Trade the momentum.** A new kind of market: momentum markets trade the swing of an NFL or soccer game while it happens, not its final outcome: Swing (five-minute Up or Down windows on a team's win chance) and Perps (up to 5x on it, Phoenix-style), both priced on the median of World, Polymarket and Kalshi, on Solana devnet. Under them, one screen for every position a Solana wallet holds on the game, with each venue's price side by side, and Lock profit to hedge those bets. Mentioned's word markets are built in but hidden for now (`SHOW_MENTIONED=true` brings them back). Built for Solana's "Game-Day Mode for Prediction Markets" request for startups. It reads every venue over its public API or straight from Solana, and places Mentioned trades through Mentioned's own sign-in and trading proxy, and Polymarket trades through Jupiter.

## Run

```bash
pnpm install
pnpm dev
```

Open http://localhost:3100. No keys and no `.env.local` needed. The first load reads World's markets from Solana, which takes about a minute on the public endpoint, then caches them in `.cache/`.

| Command | What it does |
|---|---|
| `pnpm test` | World, matching, replay, routes and rendering |
| `pnpm check:live [wallet] [game-id]` | Reads every source once and prints what it found (reads only) |
| `pnpm record <game-id> [wallet]` | Records a real game into a replay fixture |
| `pnpm replay:real` | Rebuilds the real-game replay (Timberwolves at Thunder, Nov 25 2026) |
| `DATA_MODE=replay pnpm dev` | Only the replay. Live mode offers it too, from the front page |

## Where the data comes from

| Source | Markets and prices | Positions | Trading |
|---|---|---|---|
| Mentioned | Public API: Yes/No, most-said and free markets | Public API | Yes/No words here, the rest by link |
| World | Solana: market accounts, token names, last on-chain trade | Solana: token balances, cost from the wallet's own trades | Link to World |
| Polymarket | Jupiter Prediction API | Jupiter | Buy and sell here through Jupiter (needs `JUP_API_KEY`) |
| Game | Scores from Jupiter and ESPN; plays, win probability, injuries, form, TV and the sportsbook line from ESPN | | |
| News | Headlines from Google News, kept only when the title names a team or the word | | |
| Kalshi | Public API, on unless `SHOW_KALSHI=false`; side and line read from its own wording | None | Link |

**World.** A market total names both teams ("BUF@NE Over 43.5"), and an NFL team hosts another once a season, so those are that game. A winner or spread names one team and no date. World lists a game's two winner tokens together about eight days ahead, so a pair listed then is tied to that game and says "matched by listing date" (`lib/matching/listed.ts`, checked against Polymarket's prices on eight teams). Everything else is listed under "By team" with its listing date, and never as this game's market. World posts no live quote on chain, so its prices are the last trade and say so.

## Pages

| Page | What it is |
|---|---|
| `/` | No wallet: the pitch and one "Add wallet" card, then the games in tabs. With a wallet: your profit and four figures, the game to open now on the right, then the games |
| `/positions` | Everything the wallet holds, grouped by game, filtered by source |
| `/game/[id]` | One game: the score, your profit, the line that moved it with the plays pinned on, then Words, Your bets, Plays, Markets and Info. On desktop the picked word trades in the card on the right |

### Design

One light design in the style of people.fun's profile page: a pale grey page, white cards with hairline edges, one glossy blue for the main action, big numbers with small grey labels, and large text tabs. Screens are `components/screens/HomeScreen.tsx` and `GameScreen.tsx`; every figure comes from `components/screens/data.tsx` (`GameProvider`, `useGame`) and `home.tsx` (`useHome`). The surfaces are utilities in `app/globals.css`. Blue is the main action; green and red mean up and down, and Yes and No.

## How it works

`lib/adapters` has one file per source, each validating every response. `lib/server/live.ts` polls them once for all viewers and only while someone is watching; `lib/replay/engine.ts` plays a fixture. Both produce the same records, and `/api/stream` sends each page the full state, then only what changed (`lib/model/diff.ts`).

- **Matching** (`lib/matching`): both teams plus the date, or it stays under "Other positions". Force one in `config/match-overrides.json`: `{ "mentioned:<marketId>": "<game-id>" }` (`maj:` and `free:` too).
- **The feed** (`lib/server/extras.ts`) is one list per game: scores, plays, price moves, trades, headlines, injuries and words. `lib/model/affects.ts` decides what touches a wallet.
- **Price lines** are sampled while somebody watches, over Polymarket's own minute history and Mentioned's trades. World's are its actual trades. They travel in 20-point slices (`lib/model/series.ts`), so a new point resends one slice.
- **"What happened as it moved"** (`lib/model/markers.ts`) pairs the biggest changes with the play at that moment, one play per swing. It is timing, not proof of cause. ESPN stamps some NHL plays in local time labelled UTC; a time outside the game is refused.
- **Compare** (`lib/model/compare.ts`) lines up a bet only when the side and line are stated exactly. The sportsbook line drops out at the start: it doesn't move after that.
- **"If it ended now"** (`lib/model/needs.ts`) counts only what the score, or the words said, decide, and says how many it left out.
- **Past results per word** come from Mentioned's `GET /api/word-history`, and are simply missing where Mentioned doesn't serve it yet.
- **Unknown figures are never guessed.** A position whose cost or price a source can't give is left out of the totals, and the screen says so. A source that is down is named. Play tokens are never added to dollars.
- **Trading** is Mentioned's paid Yes/No words only, through Mentioned's own sign-in, trading confirmation and paid RPC proxy, with the same $0.50 to $15 limits.
- **View a wallet** shows any address read only; "Copy link" shares it (`?wallet=`).

## Mentioned's program

`lib/amm/math.ts` mirrors the Yes/No program's fixed-point maths byte for byte, so a quote here is exactly what the program charges. `lib/amm/sdk.ts` decodes the market account and builds the buy instruction. `lib/client/attestationCopy.ts` is Mentioned's trading confirmation, word for word, because Mentioned records which version a wallet agreed to.

## Before a public launch

- A paid RPC, licensed scores, plays and news (ESPN's and Google's feeds are neither licensed nor promised), and a location check per venue (Jupiter blocks US and South Korean IPs).
- World's own API for live prices and game dates, and permission to show its mark (Polymarket and Jupiter too).
- Mentioned rate limits by IP, and every Live viewer reaches it from this server's IP.
- Sessions and caches are in memory: one instance.
