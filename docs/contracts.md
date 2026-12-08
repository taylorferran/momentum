# Momentum contracts: spec

Three Solana programs on **devnet**, with a test USDC mint and prices from real games on mainnet venues:

- **Feed** publishes a game's live win chance: the median of World, Polymarket and Kalshi.
- **Swing** runs 5-minute "win chance Up or Down" markets that work the way Polymarket's 5- and 15-minute crypto Up/Down markets do.
- **Perps** is an order-book perpetuals exchange that works the way Phoenix Perpetuals does, with a game's win chance as the underlying.

Swing and Perps share one on-chain order book (the `book` crate).

Status: built and tested in [`contracts/`](../contracts/README.md), deployed to devnet and initialised (addresses and deploy slots in [`contracts/deployments.md`](../contracts/deployments.md)), and run by the bot (§8.8). **Mainnet gate:** the IDLs are checked in (`contracts/idl`), but before real money the programs need a verified build (`solana-verify`, so the deployed bytes match this source) and an outside audit; until both, devnet only. The README lists where the code differs from this spec. The hackathon closes 2026-12-08 21:00 UTC. Where Polymarket's or Phoenix's own docs don't give a number or a rule, this spec says so and states the value chosen here.

## 1. The product, and why it isn't a copy

### The pitch

**"Trade the momentum."** Outcome markets pay you for who wins; momentum markets pay you for every swing of the game.

| On each game | What it does | Built on |
|---|---|---|
| **Swing** | Who gains on the game's Momentum line in the next five minutes, paid out every window | Swing |
| **Perps** | Up to 5x on a result's win chance, held for as long as you like until full time | Perps |
| **On a play** | Orders that fire on game events, not on prices: "if they score, go long" (§6.6) | Perps |

### What makes it different

1. **It trades the swing, not the result.** Outcome venues pay on who wins. Swing pays on every five-minute move of the line, and Perps on any move at up to 5x.
2. **Its perps settle at full time, at 0 or $1, like the outcome markets they track.** A perp that never expires drifts from the result it is meant to follow.
3. **Orders that fire on goals.** "Close my long if Chiefs score" is an order the program executes when the Feed reports the score change (§6.6). Elsewhere a trader has to guess the price a goal will hit and hope a stop fills inside the jump.
4. **A ticket that shows what each team scoring does to you,** not just a liquidation price (§8).
5. **No liquidation from one venue's spike.** The mark is a median of three, its index is a median of three venues, and nobody is liquidated while the Feed is halted after a goal (§6.8).
6. **No single venue can build it.** The index is the middle of three venues; Polymarket can't price off Kalshi's book, and neither can the others.

### Who else is near this

| Product | What it is | How Momentum differs |
|---|---|---|
| Levr Bet | Leveraged sports betting, up to 5x, an LP vault takes the other side, live odds feed | Order book, not a vault. Five-minute Swing windows. Event-triggered orders. Three-venue price |
| Perp.com | Perps on Polymarket outcomes, 1x to 5x, own order book, no expiry, closed beta | Three venues, not one. Settles at full time. Event triggers. Open on devnet |
| Mash.fun (Solana) | Long or short team stat indices (goals, corners, clean sheets) | Win chance, not stat indices. Hedging |
| Oddsline | Open-source testnet prototype with an LP vault against every perp | Order book, hedging, event triggers |
| PancakeSwap Prediction, Polymarket and KuCoin 5-minute crypto markets | Up/Down on crypto prices | Same mechanic as Swing, new underlying: a game's live win chance |
| Quantish Oracle, DeFi Rate, RedStone | Combined or single-venue prediction prices, for settlement or display | Momentum's Feed is a live in-game price that its own markets trade and settle on |

The mechanics are proven elsewhere. What's new is the underlying (a game's live win chance, from three venues) and the payout rhythm: every five minutes, or on a play, not at full time.

### How it works

No single venue's price is the true win chance, but the median of three venues is hard for one trader to move, and only Momentum computes it. Swing lets a fan trade whether that number will be higher or lower in five minutes. Perps lets them hold a leveraged long or short on it for the rest of the game, or hedge what they hold. Both run on a real order book, both settle from the same Feed, and the house supplies starting liquidity with a market-making bot that anyone can compete against.

## 2. Shared conventions

- **Framework:** Anchor workspace in `contracts/` with `programs/gusdc`, `programs/feed`, `programs/swing`, `programs/perps` and one shared Rust crate, `crates/book`.
- **Units:**
  - USDC uses 6 decimals.
  - Prices and probabilities are `u32` parts per million (ppm): `1_000_000` is 100%, and is also $1 per contract or share.
  - Sizes are `u64` in micro-units: `1_000_000` is one share or one contract.
  - `value_usdc = size * price_ppm / 1_000_000`.
- **Time:** unix seconds from `Clock`. Order expiry uses slots, as Phoenix does.
- **Collateral:** one mint per deployment. On devnet that's gUSDC, from Momentum's own `gusdc` program: its admin (the keeper) mints any amount for house liquidity, and anyone can take 100 a day from its on-chain faucet.
- **Rounding:** against the user. Payouts round down, fees round up. All arithmetic is checked.
- **Events:** every state change emits an Anchor event, so history can be rebuilt from the chain.

## 3. Feed program

One account per (game, outcome), updated by a single oracle key held by the Momentum server. Outcomes 0 to 2 are the results, which Perps trades. Outcome 3 is the **share** (the Momentum line on screen): one number for the whole game, the home side's win chance plus half the draw. Each venue's share is worked out from its three prices scaled to add up to one, and the oracle publishes the median of those, under the same rules as a result. Swing trades the share; it has no Perps market.

### `Feed` account (PDA `["feed", game_hash, outcome]`, where `game_hash = sha256(game_id)[..16]`)

| Field | Type | Meaning |
|---|---|---|
| `game_id` | [u8; 40] | e.g. `epl-2026-12-02-mun-new` |
| `outcome` | u8 | 0 home, 1 away, 2 draw, 3 share |
| `price_ppm` | u32 | Median win chance right now |
| `twap_ppm` | u32 | Average of the oracle's samples over the last 60 seconds |
| `spread_ppm` | u32 | Highest venue minus lowest |
| `venues` | u8 | Bitmask: 1 World, 2 Polymarket, 4 Kalshi |
| `publish_ts` | i64 | When the server read the venues |
| `seq` | u64 | Increases by one per update |
| `status` | u8 | 0 Live, 1 Halted, 2 Final |
| `final_ppm` | u32 | 0 or 1_000_000 once Final |
| `score_home`, `score_away` | u16 | The score, from the scoreboard |
| `period` | u8 | Quarter or half, 0 before the start. A half-time or quarter break raises it |
| `play_seq` | u32 | Increases by one on every scoring play and every period change. Event-triggered orders watch it |
| `last_play` | u8 | What the last `play_seq` step was: 1 home scored, 2 away scored, 3 period ended, 4 period started |
| `history` | [Sample; 64] | Ring buffer of `(publish_ts, price_ppm, twap_ppm, status, play_seq)`, about 3 minutes at one update per 3 s |

### Instructions

| Instruction | Signer | Checks and effect |
|---|---|---|
| `init_config(oracle)`, `set_oracle(oracle)` | admin | |
| `create_feed(game_id, outcome)` | admin | |
| `publish(readings, twap, ts)` | oracle | Not Final. `readings` is each venue's price and the time the oracle read it (`{venue, price_ppm, read_ts}`, at most one per venue, `read_ts <= ts`). `ts` later than the last update and no more than 5 s in the future. The program drops a stale reading (an order book older than `FRESH_BOOK_S` 20 s, a World trade older than `FRESH_TRADE_S` 60 s), needs Polymarket and Kalshi both fresh, and takes the median of what is left itself; `twap` must lie within the last minute's samples, give or take 2 cents. Sets status Live, appends to `history`, emits `Published` and `ReadingsPublished` (every reading, so anyone can check the median against the venues) |
| `play(kind, score_home, score_away, period, ts)` | oracle | Not Final. The score may only go up, and only on the side that scored. `play_seq += 1`. Sets status Halted (the goal guard, below) |
| `halt(ts)` | oracle | Sets status Halted and appends a Halted sample |
| `finalize(final_ppm)` | oracle | 0 or 1_000_000; the share also 500_000 (a draw). Sets status Final. Can't be undone |

### How the server computes a price

- Every 3 s per watched game, read each venue's price for the outcome, and when it was read:
  - Polymarket and Kalshi: the mid of best bid and best ask.
  - World: its last trade.
- Send them all; the program drops the stale ones (20 s for an order book, 60 s for World's last trade) and takes the median (with two, their mean). Publishing needs both order books fresh, so the bot holds back and logs which venue is missing. `twap` is the mean of this oracle's published medians over the last 60 s, as Polymarket's resolution uses a 60-second TWAP.
- Halt when fewer than two venues remain or they are more than 8 cents apart.
- **Goal guard:** on every scoring play from the scoreboard, send `play` (which halts the Feed) at once, before the venues have repriced. Resume publishing only when the venues have agreed within 8 cents for 10 seconds (three updates in a row). The price after a goal is therefore the price the venues settle on, not the first print from the quickest one.
- Period changes (half-time, end of a quarter) are sent with `play` too, so orders can trigger on them, but they don't need the venues to settle first: publishing resumes on the next update.
- Finalize once at least two venues and the scoreboard agree the game is over.

**Trust:** the oracle is one server key, kept apart from the keeper's and the house's (three keys, three roles: the key that prices the game is not the one that trades against you). What it can't do is invent a price out of nothing: every venue's price and read time is on chain in `ReadingsPublished`, the program takes the median itself and refuses stale or one-sided inputs, so a wrong number can be shown wrong against the venues afterwards. It is checkable, not trustless. The route to trustless is a signer committee (several independent oracles, the program taking the median of their medians) or a Switchboard feed running the same job; the instruction already takes raw readings, so either fits without changing Swing or Perps.

## 4. The `book` crate: one on-chain order book for both programs

Both Swing and Perps match orders on chain with the same engine, so it's written and tested once.

- **Book:** price-time priority, FIFO at each price, in a fixed-size slab inside a `Book` account. Each side holds up to 512 resting orders.
- **Prices:** integer ticks. Swing uses ticks of 1 cent (1..99). Perps uses ticks of 0.1 cent (1..999).
- **Sizes:** integer lots. One Swing lot is 1 share. One Perps lot is 0.01 contract.
- **Matching:**
  - An incoming buy fills against the lowest ask first, an incoming sell against the highest bid first.
  - At the same price, the oldest order fills first.
  - Fills happen at the resting order's price.
- **Order kinds:**
  - `Limit`: crosses what it can, then rests the remainder.
  - `PostOnly`: never takes. Refused if it would cross.
  - `ImmediateOrCancel`: takes what it can and cancels the rest, with an optional price cap.
  - `FillOrKill`: an IOC that must fill at least a minimum size or does nothing.
  - `Market`: an IOC with no price cap.
- **Order options:**
  - `last_valid_slot`: optional expiry. Expired orders are skipped and removed when touched.
  - `match_limit`: caps how many resting orders one incoming order may consume, to bound compute.
  - Self-trade behaviour: `Abort`, `CancelProvide` (the default) or `DecrementTake`, the same three as Phoenix.
- **Limits:** at most 64 resting bids and 64 resting asks per trader per book, as on Phoenix.
- **Result:** the engine returns a list of fills `(maker, taker, price, lots)`. Each program then settles the fills its own way (§5, §6). The engine itself never moves tokens.

## 5. Swing program: 5-minute Up/Down markets, the Polymarket way

### What a market is

- **One market per window.** Each 5-minute window on a game is its own market, for example "Newcastle win chance, Up or Down, 21:45 to 21:50".
- **Two tokens per market:** Up and Down, each an SPL token whose mint authority is the market's PDA. One Up plus one Down is always worth exactly $1.
  - `split`: 1 gUSDC in, 1 Up and 1 Down out.
  - `merge`: 1 Up and 1 Down in, 1 gUSDC out.
  - So every share in existence is fully backed, and the program can never owe more than it holds.
- **Price to beat:** the Feed's 60-second TWAP at the window's start, plus the clock's drift (below). Changed on 2026-12-07; before that it was the start alone.
- **Final price:** the Feed's 60-second TWAP at the window's end.
- **Resolution:** **Up if the final price is above the price to beat, Down if it is below, and a tie if it is within 500 ppm of it** (`TIE_PPM`, 0.05 on the screen's 0 to 100 scale, so a tie is exactly what the screen shows as no change). Polymarket resolves a tie Up; that suits a crypto price, which is almost never exactly level, but the Momentum line is often flat for minutes, which would make Up win nearly every quiet window. Changed on 2026-12-06.
- **Payout:** each winning token redeems for $1 and each losing token for $0; on a tie every token, Up or Down, redeems for 50¢ (the same `STATUS_HALF` as a window with no price). That is close to a refund, since a level line trades near 50¢; an exact refund isn't possible, as shares change hands at many prices. There's no redemption deadline.

### The clock's drift

A win chance doesn't drift on average, but it moves unevenly: with no score, a leading side's chance creeps up as the clock runs down, and a score makes it jump the other way. Judged against the start alone, the side that gains when nothing happens wins most windows (a soccer side 1-0 up would win about nine in ten), the house quoting 50¢ at the start is picked off, and a lopsided game has only one side worth backing. So the price to beat is the start plus where the line would go in the window with no score:

- **The drift** is the scenario model's (`lib/model/scenario.ts`, used by the scenario ticket too) worked out in `lib/sim/drift.ts`. Soccer: each side scores at random (Poisson), at rates fitted so the model's home, draw and away chances match the Feeds' prices now; the drift is the model's line after the window's game time with no goal, minus its line now. NFL: the final margin is normal around an expected margin fitted to the home price, and the drift is what five wall minutes of clock (about 1.6 game minutes) do to it with no score. Other leagues: 0.
- **Examples** (soccer, the share): 0-0 at 30', -0.2 (the line slides toward a draw); 1-0 at 30', +0.6; 1-0 at 65', +1.5; 0-1 at 60', -2.0. NFL: 7 points up with 9:00 left, about +2.
- **On chain:** `record_beat(drift_ppm)` is signed by the keeper or the oracle (`config.resolver`), which work it out from the score and the clock as the window starts. `beat_ppm` is the start's TWAP plus the drift, and the drift is kept in `drift_ppm` (it sits in what was reserved space, so the account's layout didn't change; windows recorded before read 0). The drift is capped at `MAX_DRIFT_PPM` (50,000, 5 on the line), and the price to beat must be recorded within `RECORD_GRACE_S` (90 s) of the start, else the window resolves 50/50. `BeatRecorded` carries the start, the drift and the price to beat, so anyone can check the number against the model.
- **What Up means:** the line beat the clock. With the drift in, a window is close to 50/50 at its start whatever the score, and the house quotes it so: its fair value expects the part of the drift still to come (`swingQuote` in `lib/sim/house.ts`).
- **Trust:** the drift is the oracle's figure, as the price is. The cap bounds what a wrong one can do, and the inputs (score, clock, Feed prices) are public.
- **Limits:** the clock is the scoreboard's, read every few seconds; soccer assumes 2 and 4 minutes of stoppage, the NFL 3 hours 10 for 60 minutes of clock. Possession isn't modelled beyond what the home price already says.

### Timing

- Windows are back to back and don't overlap: 300-second windows aligned to the clock (21:45, 21:50, ...), for each game while it is live.
- Each window's market is created well before it starts: the keeper creates every window for the next 60 minutes. That's a shorter lead than Polymarket's day ahead, because a game's length isn't known in advance.
- Trading is open from creation until the window ends. Trading after the start is allowed: like on Polymarket, a share's price moves as the window plays out.
- Several durations could run at once (5, 15 minutes). Version 1 ships 5 minutes only.

### The order book

There is one book per market, priced as the Up price in cents. A Down order is the same book seen the other way round:

| A user wants to | Book side | Price on the book | Escrowed |
|---|---|---|---|
| Buy Up at p | bid | p | p gUSDC per share |
| Sell Up at p | ask | p | 1 Up per share |
| Buy Down at q | ask | 1 - q | q gUSDC per share |
| Sell Down at q | bid | 1 - q | 1 Down per share |

A bid matched with an ask settles one of four ways. These are the same three kinds of match that Polymarket's exchange uses (normal, mint and merge), with the normal match happening on either token:

| Bid | Ask | Settlement |
|---|---|---|
| Buy Up | Sell Up | Up moves to the buyer, gUSDC to the seller |
| Buy Up | Buy Down | **Mint:** the two escrows add to $1, which is split into 1 Up and 1 Down, one to each buyer |
| Sell Down | Sell Up | **Merge:** 1 Up and 1 Down are merged into $1, which is paid out to the two sellers |
| Sell Down | Buy Down | Down moves to the buyer, gUSDC to the seller |

Fills are at the resting order's price, and a taker who escrowed more than the fill price gets the difference back in the same instruction.

### Fees

Polymarket's taker fee formula, at its rate for 5- and 15-minute crypto markets:

```
taker_fee = shares * fee_rate * p * (1 - p)     fee_rate = 0.05, p = fill price
maker_fee = 0
```

- 100 shares at 50¢ pay $1.25.
- The fee is paid in gUSDC by the taker and goes to the treasury.
- Polymarket also gives makers a rebate of up to 15% of the taker fees their fills generate. That's out of scope for version 1, and the house market maker doesn't need it.

### Accounts

**`SwingConfig`** (PDA `["config"]`)

| Field | Meaning |
|---|---|
| `admin`, `keeper` | The keeper creates markets |
| `mint`, `treasury`, `feed_program` | |
| `fee_rate_bps` | 500, which is 0.05 |
| `window_s` | 300 |
| `paused` | |

**`SwingMarket`** (PDA `["market", feed, start_ts]`)

| Field | Meaning |
|---|---|
| `feed`, `start_ts`, `end_ts` | |
| `up_mint`, `down_mint` | Mint authority is this PDA |
| `vault` | gUSDC backing every Up/Down pair, plus open-order escrow |
| `up_escrow`, `down_escrow` | Tokens escrowed by resting sell orders |
| `book` | The `Book` account |
| `beat_ppm`, `final_ppm` | Price to beat (the start's TWAP plus the drift) and final price |
| `drift_ppm` | The clock's drift in `beat_ppm` (i32; 0 on windows recorded before 2026-12-07) |
| `status` | 0 Trading, 1 Resolved Up, 2 Resolved Down, 3 Resolved 50/50 |

### Instructions

| Instruction | Signer | Checks and effect |
|---|---|---|
| `create_market(start_ts)`, then `create_market_vaults()` in the same transaction | keeper | The Feed is Live, `start_ts` is aligned to the window and in the future. Creates the mints and book, then the vault and escrows |
| `split(amount)`, `merge(amount)` | user | Market Trading |
| `place_order(side, token, price, size, kind, options)` | user | Market Trading, `now < end_ts`. Moves the escrow in, runs the book, settles each fill as in the table above and charges the taker fee |
| `cancel_order(id)`, `cancel_all()` | user | Returns the escrow |
| `claim()` | maker | Pays out what fills credited to the maker's `SwingBalance` (makers are settled there, not in their wallets) |
| `record_beat(drift_ppm)` | keeper or oracle | After `start_ts` and at most 90 s after it, `|drift_ppm| <= 50,000`. Takes the first Live sample in the Feed's `history` with `publish_ts >= start_ts` and stores its TWAP plus `drift_ppm` as `beat_ppm` |
| `resolve()` | anyone | After `end_ts`, with `beat_ppm` set. Takes the first Live sample at or after `end_ts` as `final_ppm`; if the Feed went Final first, uses `final_ppm` from the Feed. Sets Up or Down. Cancels resting orders lazily (each is returned on its owner's next instruction or a `cancel_all`) |
| `resolve_invalid()` | anyone | If no Live sample exists within 60 s of `start_ts` or `end_ts`, or no price to beat was recorded within 90 s of the start, the market resolves 50/50: Up and Down each redeem for 50¢. This mirrors how Polymarket settles a market that can't be decided |
| `redeem(amount)` | holder | Market resolved. Burns tokens and pays $1, $0 or 50¢ each |

### Market maker (off chain, the house's)

The bot quotes both sides of every open window from the house wallet, using the same instructions as anyone else: fair value `Φ((x - beat) / (σ * sqrt(τ)))`, a cent or two either side, smaller near the end, pulled while the Feed is Halted. The full rules are in §8.4. Anyone can quote against it.

### Rent

A window opens a book, a vault and two escrows, about 0.034 SOL of rent paid by the keeper. Once every holder is paid and the book is empty, the keeper calls `close_window`: the dust in the vault goes to the treasury and the four accounts close, their rent back to the keeper. The two share mints stay (an SPL mint can't be closed). The bot does this for every decided window.

### Who may take

An order that can take liquidity needs the relay's signature (`RELAYER`, Kora's fee payer behind `/api/relay`) as well as the trader's. The relay holds a taker order for `RELAY_TAKER_DELAY_MS` (2 s by default) before sending it: a speed bump, the way Betfair delays in-play bets, so nobody hits the house's quotes faster than the house can requote after a play. Makers and cancels are not delayed. The same rule holds in Perps.

## 6. Perps program: the Phoenix way, on win chance

These perps copy Phoenix's design: an on-chain order book with FIFO matching and market-maker "splines", trader accounts with cross and isolated margin, mark price as a median of three prices, hourly funding, risk tiers, and liquidation that escalates from the book to a backstop account and then to auto-deleveraging (ADL). The numbers and formulas are Phoenix's where its docs give them. Section 6.9 lists every change made because the underlying is a sports win chance.

### 6.1 Markets and contracts

- One market per Feed, for example "Newcastle to win".
- A contract is worth the win chance in dollars: 1 contract at 62% is $0.62 of notional. `notional = |size| * mark`.
- Prices tick at 0.1 cent. Sizes are in lots of 0.01 contract.

### 6.2 Index price and mark price

- **Index price** is the Feed's `price_ppm`, the three-venue median.
- **Mark price** uses Phoenix's median-of-three. The third part takes the form Phoenix uses for real-world-asset perps, because no outside perp exists on a sports result to stand in for Phoenix's "other exchanges" price:

```
book_price = median(best_bid, best_ask, last_trade)
basis_ema  = EMA over 375 slots of (book_mid - index)
mark       = median(index, book_price, index + basis_ema)
```

- **Price bounds:** as on Phoenix's real-world-asset markets, the engine won't fill outside `index ± 1 / max_leverage`. At 5x that's ±20 cents. It also never fills outside 1 cent to 99 cents.

### 6.3 Trader accounts

These follow Phoenix's account model:
- A trader account is a PDA `["trader", authority, portfolio_index, subaccount_index]`.
- **Subaccount 0 is cross margin.** It holds up to 8 positions; Phoenix allows 128, but every position's market has to be passed in to check margin, so the cap here is lower.
- **Subaccounts above 0 are isolated:** one position each, funded from the cross account. Once funded, its losses never draw on the cross account.
- **`position_authority`** may trade but can't deposit or withdraw. By default it's the same key as `authority`.
- **Collateral** is gUSDC only. Phoenix also takes SOL and cbBTC at an 80% value; that's out of scope here. PnL, funding and fees all settle in gUSDC.

### 6.4 Margin

Copied from Phoenix:

```
effective_collateral = deposits
                     + positive_upnl * upnl_factor        (upnl_factor = 100%)
                     + negative_upnl                       (in full)
                     + unsettled_funding

position_margin = notional / max_leverage(tier for |size|)
initial_margin  = sum over markets of [ position_margin
                                      + max(Δmargin if all bids fill, Δmargin if all asks fill) * limit_order_factor ]
                                      (limit_order_factor = 100%, reduce-only orders add nothing)

cancel_margin      = initial_margin * 0.73
maintenance_margin = initial_margin * 0.50
backstop_margin    = initial_margin * 0.20
high_risk_margin   = initial_margin * 0.10
```

The four threshold ratios are the ones in Phoenix's worked example (801.5, 547.5, 219.0 and 109.5 against 1,095.0 of initial margin).

**Leverage tiers** (chosen here; §6.9 explains why they are low):

| Position size | Max leverage |
|---|---|
| Up to 10,000 contracts | 5x |
| Up to 50,000 | 3x |
| Above 50,000 | 2x |

The tier is chosen from the whole position's size and applies to all of it, as on Phoenix.

**Risk tiers**, from Phoenix, with what each allows:

| Tier | When | Effect |
|---|---|---|
| 0 Safe | EC >= initial | Anything |
| 1 At risk | cancel < EC < initial | Only orders that reduce risk |
| 2 Cancellable | maintenance < EC <= cancel | Anyone may cancel this account's risk-increasing orders |
| 3 Liquidatable | EC < maintenance | Liquidation through the book |
| 4 Backstop | EC < backstop | Position moves to the backstop account |
| 5 High risk | EC < high_risk | ADL allowed |

EC is effective collateral.

### 6.5 Funding

Phoenix's formula, with its crypto parameters:

```
premium = (mark - index) / index        sampled every minute, averaged over the hour as P
F (per 8 hours) = m * [ P + clamp(I - P, -R, R) ]      I = 0.01%, R = 0.05%, m = 1
paid every hour: size * index * F / 8      longs pay shorts when mark > index
```

- **Cap:** Phoenix's docs don't publish the hourly cap. It is 0.5% per hour here.
- **Pending funding:** kept through an accumulator, `(accumulator_now - accumulator_at_entry) * size`, so unsettled funding counts in account health, as on Phoenix.
- **Rounding up a game:** games last about two hours, so funding also settles at the moment the market settles (§6.8).

### 6.6 Order types

Order types are those in `book` (§4): limit, post-only, IOC, FOK, market, reduce-only, slot expiry and self-trade prevention.

**Take profit and stop loss:**
- Reduce-only orders that trigger on the **mark price**:
  - Long: take profit fires when mark >= TP; stop loss when mark <= SL.
  - Short: take profit fires when mark <= TP; stop loss when mark >= SL.
- Executed as IOC with a slippage limit: 0.25% for take profit and 10% for stop loss by default, Phoenix's defaults, or the order's own `slippage_ppm`. The app sends 2% with each take profit: 0.25% of a 60¢ mark is 0.15¢, inside the house's 0.2¢ half spread, so it would fill nothing, and the program spends the conditional whether or not it fills.
- Anyone may trigger one once its condition holds, and the keeper does.
- Turning a position into the other side cancels its TP and SL, as on Phoenix.

**Event triggers (Momentum's own, not on Phoenix):** a conditional order can also fire on something that happens in the game rather than on a price.

| Trigger | Fires when the Feed shows |
|---|---|
| `HomeScores`, `AwayScores` | `play_seq` past the value stored with the order, with `last_play` the matching side (any score since the order was placed counts, in order) |
| `NextScoreBy(side)` | The first scoring play after the order was placed is by `side`. If the other side scores first, the order is cancelled |
| `PeriodEnds(n)` | Period `n` has ended (half-time, end of a quarter) |
| `ScoreIs(home, away)` | The score has become exactly this |

- An event-triggered order can open, add to, reduce or close a position. Opens and adds are checked against margin when they fire, not when placed.
- It fires the moment its play lands, while the goal guard still holds the Feed: the bot sends it in the same transaction as the `play` (§8.8), so it executes as IOC, with the order's own slippage limit, against the book as it stood before the goal, before the venues reprice. This is the selling point, and it is an option the house writes, so it is priced as one:
  - **A premium up front.** Arming a trigger (`place_conditional`) charges a premium from the account to the house: a rate per contract per minute, for `ARM_S` (15 minutes) of cover. The house sets the home and away rates with `set_trigger_rates` from its own model of the next goal (the bot requotes them when they move 15% or every few minutes). An armed trigger past `ARM_S` is spent.
  - **Never while halted.** A trigger can't be armed while the Feed is halted (`HaltedArm`): by then the play may already be known.
  - **Missed, not spent.** If a play fires a trigger into an empty book it fills nothing, emits `ConditionalMissed` and stays armed for the next play until it expires; the bot's goal record counts fills apart from fires.
  - **The speed bump.** Plain taker orders wait 2 s at the relay (§5, Who may take), so nobody beats the house's requote after a play by hand; the trigger is the one way to the pre-goal price, and it was paid for.
  (Changed 2026-12-06 to fire against the pre-goal book; the premium and the arming rule since 2026-12-07.)
- Plain orders still can't open while the Feed is halted, and TP/SL still wait for a Live Feed.
- If the Feed is Final before it fires, it's cancelled.
- The order stores the `play_seq` at placement, so it can never fire on a play that happened before it existed.

**Fees** are Phoenix's: **taker 3.5 bps, maker 0.5 bps** of matched notional, paid to the treasury.

### 6.7 Splines: how the house market maker quotes

These copy Phoenix's spline liquidity, so the market maker can requote the whole book in one cheap update each time the Feed moves.
- **A spline** is a market maker's `mid_price` plus up to 10 regions per side.
  - Each region has `start_offset` (inclusive), `end_offset` (exclusive), `density` (lots per tick), `top_level_hidden_take_size` and `lifespan` in slots.
  - A bid offset x is priced at `mid - x` and an ask offset at `mid + x`.
  - A region's size is `(end - start) * density`.
- **Matching:**
  - A spline never skips a better FIFO price.
  - At the same price the spline fills first, then FIFO.
  - Several splines at one price share a fill in proportion to their size, rounded down, with the dust going in order.
- **Fees:** the spline pays no fee. The taker pays the normal taker fee.
- **Limits:** a spline is capped by `max_position_size {long, short}` and `leverage_decrease_bps`. An account with a spline can't also place FIFO orders, as on Phoenix.
- **The house market maker:** the bot runs a spline per market from the house vault, centred on the Feed price, leaning against the house's own position and capped so the vault can't be liquidated (§8.3). That gives the book real depth from the first minute, so one trader can trade alone.

### 6.8 Liquidation and settlement

**Liquidation**, escalating as on Phoenix:
1. **Through the book (tier 3):** the account's risk-increasing orders are cancelled, then its position is closed through the book with IOC orders. This may be partial, but each step has to improve the account's health or close the position. Each step is capped at 10% of the book's depth within 5 cents of the mark; the cap is chosen here, as Phoenix doesn't publish its own.
2. **Backstop (tier 4):** the position and the account's remaining collateral move to the backstop account at the mark. The keeper then unwinds it through the book. The backstop account is funded by the house on devnet, and its losses and gains are the house's.
3. **ADL (tier 5, or when the backstop can't cover):** the losing position is closed against the most profitable trader on the other side, at the mark. "Most profitable" is ranked by unrealised PnL × leverage. Phoenix doesn't publish its ranking, so this one is chosen here.

**Liquidation fee:** 1% of the closed notional, half to whoever called the liquidation and half to the backstop account. Phoenix doesn't publish its fee, so this is chosen too.

**Settlement at full time** (§6.9): when the Feed turns Final, the market moves to Settling:
- every resting order and spline is cancelled;
- funding is settled one last time;
- `settle_position` closes each position at `final_ppm` (0 or $1 a contract).

Nothing is liquidated during settlement. Any shortfall goes to the backstop account, then ADL.

**No liquidation while Halted.** While the Feed is Halted (after a goal, or while the venues disagree) no account may be cancelled, liquidated, backstopped or deleveraged. They resume on the first Live price. The goal guard (§3) means that price is where the venues agreed after the play, so nobody is liquidated by one venue's first reaction. The trade-off is honest: an account that was going under anyway may end deeper under, and the backstop absorbs the difference.

**Covered accounts are never liquidated.** An isolated subaccount whose collateral covers the most its position can lose (shorts: `size * (1 - entry)`, longs: `size * entry`, plus fees and 1% of notional towards funding) is marked `covered` and skipped by every liquidation step. If funding wears the buffer away, the flag drops and normal margin rules apply.

### 6.9 What changes because the underlying is a sports win chance

| On Phoenix | Here | Why |
|---|---|---|
| Never expires | Settles at 0 or $1 at full time | A win chance becomes certain when the game ends |
| Oracle is a spot price | Oracle is the three-venue median Feed | No single venue is the price |
| Third mark component is other exchanges' perp prices | Index plus the book's smoothed basis (Phoenix's real-world-asset form) | No outside perp exists |
| 25x to 40x on major crypto | 5x, 3x, 2x | A goal moves the price 20 to 40 cents in one jump. Phoenix's riskiest market, ANTHROPIC, is 6x and isolated only |
| Fills anywhere inside the bounds | Also never below 1 cent or above 99 cents | A win chance can't leave 0 to 1 |
| (not applicable) | Trading Halted means only cancels and reduce-only orders, and no liquidations | The Feed halts after every goal until the venues agree, and when they disagree or go quiet |
| Conditional orders trigger on price | Also on game events: scores, the next score, the end of a period | Fans think in plays, not ticks |
| (not applicable) | Fully covered isolated accounts can't be liquidated | A fully funded position must not vanish halfway through a game |

### 6.10 Accounts

| Account | PDA | Holds |
|---|---|---|
| `PerpsConfig` | `["config"]` | Admin, keeper, mint, treasury, backstop account, Feed program, paused |
| `PerpMarket` | `["market", feed]` | Parameters, tiers, funding accumulator and premium samples, basis EMA, last trade, status (Open, Halted, Settling, Settled) |
| `Book` | `["book", market]` | FIFO slab (§4) |
| `Splines` | `["splines", market]` | Up to 8 registered splines |
| `Trader` | `["trader", authority, portfolio, subaccount]` | Collateral, positions (market, size, quote position for the entry price, funding snapshot), open order count, conditional orders (with the `play_seq` at placement for event triggers), `covered` flag for isolated accounts |
| `Vault` | Associated token account of `PerpsConfig` | Every trader's collateral |

**Entry price** follows Phoenix: `entry = |quote_position| / |size|`. It's recalculated when a position grows, kept when it shrinks (realising PnL on the part closed), and reset when the position closes or flips.

### 6.11 Instructions

| Instruction | Signer | What |
|---|---|---|
| `create_trader(portfolio, subaccount)`, `delegate(position_authority)` | authority | |
| `deposit(amount)`, `withdraw(amount)` | authority | A withdrawal must leave the account at tier 0 |
| `fund_isolated(amount)`, `sweep_isolated()` | authority, anyone after close | |
| `place_order(...)`, `cancel_orders(ids)`, `cancel_all()` | position authority | Margin is checked after matching. Every market the account holds is passed in |
| `place_conditional(trigger, ...)`, `trigger_conditional(id)` | position authority, anyone | Trigger is a mark price (TP/SL) or a game event (§6.6) |
| `mark_covered()` | anyone | Sets or clears an isolated account's `covered` flag (§6.8) |
| `register_spline(...)`, `update_spline(mid, regions)` | market maker | |
| `crank_funding()` | anyone, every minute | Samples the premium and settles hourly |
| `cancel_risky_orders(trader)` | anyone at tier 2 or worse | |
| `liquidate(trader, market, lots)` | anyone at tier 3 or worse | |
| `backstop(trader, market)`, `adl(loser, winner, market)` | anyone at tier 4 / 5 | |
| `settle_market()`, `settle_position(trader)` | anyone | After Final |
| `add_market(feed, params)`, `set_params(...)` | admin | |

## 7. (Removed) Hedging bets held on other venues

An earlier design hedged a bet held on World, Polymarket or Kalshi with an opposite Perps position in a covered isolated account, so full time paid the same either way. The app no longer offers it. The Perps program keeps isolated and covered subaccounts (§6.8), and the app still shows and closes any that are open.

## 8. The bot, and the other off-chain pieces

Swing and Perps need someone on the other side of every trade from the first minute, prices on chain every few seconds, and the clock-driven work no trader will do (open windows, resolve them, crank funding, liquidate, settle). One long-running process does all of it: **the bot**. With it running, a single trader can trade alone, against the house.

None of this needs a program change. Everything below uses instructions the deployed programs already have; §8.9 lists the one optional later addition.

### 8.1 The process

- **One Node process, separate from the Next app:** `pnpm bot`, entry `bot/index.ts`, SERVER-ONLY code under `bot/`. Two reasons it isn't inside the web server:
  - the web server's pollers only run while someone is watching (SPEC.md, Architecture); the bot has to run all game whether anyone is looking or not;
  - it holds three signing keys, which stay out of the process that serves pages.
- **It reuses the app's readers** (`lib/adapters/*`: Jupiter for Polymarket and scores, Kalshi, World over Solana, ESPN) and the app's pure models (`lib/sim/feed.ts` for the median, TWAP and goal guard; `lib/sim/house.ts` for the quotes, §8.3). The browser preview and the bot quote with the same function, so what the page shows before deploy is what the bot will do.
- **Run one copy.** Two bots would fight over the same accounts and requote over each other. One deployment runs one process; the status endpoint (§8.7) shows its process id and start time so a second copy is easy to spot.
- **Restarts are safe.** Everything it needs is read back from chain on start: Feeds, markets, the house account's positions, open Swing orders. It keeps no state it can't rebuild.

### 8.2 The loops

| Loop | Every | What it does |
|---|---|---|
| Slate | 60 s | Which games get Feeds and markets: NFL and Premier League games starting within 2 hours or live (`LIVE_LEAGUES`). Creates Feeds (`feed.create_feed`) and Perps markets (`perps.add_market`) for new ones |
| Oracle | 3 s per live game | Reads every venue, publishes the median and TWAP (`feed.publish`), or `halt` when fewer than two venues remain or they disagree by more than 8¢ (§3) |
| Scoreboard (the goal path, `lib/server/goals.ts`) | 2 s per live game | Four sources race: ESPN's scoreboard (2 s), ESPN's play-by-play (3 s), Jupiter's scores (2 s), and a drill. The first to show a new score wins, with no second source asked (speed over a goal taken back, which can't be undone on chain). The bot then sends, at once and to every RPC endpoint, one transaction per Feed with the `feed.play` and every event trigger it sets off on that market (three in the transaction, the rest straight after). A drill on devnet: the play and the trigger on chain 0.5 s after the goal was seen, the order filled at the house's pre-goal ask 0.9 s after. Full time, once two venues and the scoreboard agree, sends `feed.finalize` |
| Price jumps | 2 s per live game | Kalshi's winner markets and Polymarket's winner midpoints. A move of 8¢ or more between two reads halts the game's Feeds at once (`feed.halt`) and holds publishing for 20 s, so nobody opens against the house's old quotes before a scoreboard shows what happened |
| Perps quotes | every Feed update, every fill seen, and at least every 20 s | Recomputes and sends `update_spline` per market (§8.3) |
| Swing quotes | every Feed update and every fill seen | Cancels and replaces the house's two orders in each open window (§8.4) |
| Swing windows | 5 s | `create_market` and `create_market_vaults` for every window starting in the next 60 minutes; `record_beat` with the clock's drift just after each start; `resolve` (or `resolve_invalid`) just after each end; then `redeem` and `claim` the house's own shares and proceeds |
| Funding | 60 s per market | `crank_funding` |
| Triggers | with each `play`, and every keeper pass (10 s) | Event triggers go in the same transaction as their `play` (the goal path above), from the event triggers the last keeper pass read, so one placed in the 10 s before a goal fires on the next pass instead. The keeper pass sends `trigger_conditional` for every TP/SL whose mark condition holds (Live Feed only) and every event trigger whose play has happened (halted or not), read from all `Trader` accounts' conditional orders |
| Risk | every Feed update | For each trader account with a position in the market: `cancel_risky_orders` at tier 2, `liquidate` at tier 3, `backstop` at 4, `adl` at 5. Skipped while the Feed is Halted, as the program requires |
| Covered flags | 60 s | `mark_covered` on isolated accounts whose funding buffer has moved across the line |
| Settlement | on Final | `settle_market`, then `settle_position` for every trader in it |

Accounts to watch are found with `getProgramAccounts` filtered by market, cached, and refreshed from the programs' events (`SplineUpdated`, fills, `ConditionalDone`) through a websocket subscription.

### 8.3 The house vault and its Perps quotes

**The vault** is a Perps trader account owned by the house key: `create_trader(1, 0)` from the house wallet, funded with gUSDC the admin mints (`gusdc` mints without limit on devnet). It registers one spline per market (`register_spline`) and never places FIFO orders (a spline account can't, as on Phoenix). The backstop (`create_trader(9, 0)`) stays a separate account, so liquidation losses never eat the quoting capital.

**It can never be liquidated**, because it is sized to cover its worst case:
- each market gets a risk budget `B` dollars (default $20,000 on devnet, `HOUSE_BUDGET`);
- the most it may hold either way is `Q = B / max(I, 1 - I)` contracts, set on chain as `max_long_lots` and `max_short_lots` and refreshed with each update (the program enforces the cap: a fill that would take the house past it doesn't happen);
- a long's worst case is `I` per contract (the result goes to 0), a short's `1 - I`, so the most one market can lose is `B`;
- the vault holds at least the sum of `B` over every open market, plus 10% for funding and fees. Before each update the bot checks this and shrinks `B` for every market in proportion if the vault has fallen short.

**The quotes**, for a market with index `I`, the house's position `q` (positive long) and cap `Q`:

```
u      = q / Q                                  how full the house is, -1..1
mid    = I - skew * u                           skew = 2¢: a long house lowers its prices to find sellers
half   = h0 + k * |I - I_10s|                   h0 = 0.2¢; k = 0.5; I_10s is the index 10 s ago,
                                                 so the spread widens while the price is moving
regions, each side, as offsets from mid:
  [half,        half + 0.5¢)    density d1
  [half + 0.5¢, half + 2¢)      density d2
  [half + 2¢,   half + 5¢)      density d3
d1, d2, d3 = 40%, 40%, 20% of D, spread evenly over each region's ticks
D          = Q / 4 per side
the side that would make the house fuller is scaled by (1 - |u|):
  when u > 0 the bids thin out, when u < 0 the asks do
lifespan   = 75 slots (about 30 s) on every region
```

- **Ticks:** 0.1¢, so the regions are 2, 5, 15, 30 ticks deep. Every quote also stays inside the program's price bounds (index ± 1/max leverage, never below 1¢ or above 99¢); regions that would cross them are clipped.
- **Fills refresh the curve:** a region's `filled` counter resets on each `update_spline`, so after any fill the bot requotes with the new `q`, which moves the mid and thins the side that filled.
- **Pulled when it should be:** on `halt`, `play` or a Feed older than 10 s, the bot sends `update_spline` with no regions. It requotes on the first Live publish after.
- **If the bot dies, the quotes die with it:** every region expires after its lifespan, so a dead bot leaves an empty book within about 30 seconds, never stale prices. Traders can still cancel; nothing opens until it's back.
- **At Final:** `remove_spline`, then the house's position settles like everyone else's.

This is the same idea as Hyperliquid's HLP or Jupiter's JLP (a pool of money that is the other side of the market), kept inside Phoenix's book: the house is one maker among any others, and any trader can still post limit orders against it or in front of it.

### 8.4 The house's Swing quotes

Swing has no splines, so the house quotes with ordinary limit orders from the house wallet, two per open window:

```
fair = Φ((x - beat) / (σ * sqrt(τ)))            as §5: x the TWAP now, τ the seconds left
       0.5 before the window starts
mid  = fair + 1¢ * (house Down - house Up) / 500    a house long Down raises its Up prices,
                                                   so traders are drawn to buy Down from it
h    = 1¢, 2¢ in the last 30 s
Up bid   = mid - h       (Buy Up, escrows the price in gUSDC)
Up ask   = mid + h       (Buy Down at 1 - (mid + h): sits as an ask on the Up book)
size     = S * (τ / 300), at least 20 shares;  S = 2,000 shares
```

- Quoting both sides as **buys** means the house needs only gUSDC: a trader buying Up fills against the house's Buy Down as a mint (§5), and the house ends up holding the matching Down.
- It requotes with `cancel_all` and two `place_order`s in one transaction, on every Feed update and every fill.
- It stops quoting a window 5 seconds before its end, and pulls everything on Halt.
- After `resolve` it `redeem`s its winning shares and `claim`s its maker proceeds, so the money is back in the house wallet for the next window.
- Worst case per window: `2 * S` shares, at most $4,000 on devnet.

### 8.5 Keys, accounts and setup

| Key | Signs | Env |
|---|---|---|
| Oracle | `feed.publish`, `play`, `halt`, `finalize` | `ORACLE_KEYPAIR` |
| Keeper | `swing.create_market` and `create_market_vaults` (it also pays their rent). Everything else in §8.2 is permissionless and is signed by the keeper too, as fee payer | `KEEPER_KEYPAIR` |
| House | the house trader account (`update_spline`, deposits) and the house's Swing orders | `HOUSE_KEYPAIR` |
| Admin | config, `feed.create_feed` and `perps.add_market` (both admin-only in the programs, so the running bot needs it too), minting gUSDC for the house | `ADMIN_KEYPAIR`, default the Solana CLI wallet (the deployer) |

- Each is a keypair file path, devnet only, never in the repo, never sent to the browser. Three separate keys so a leak of one doesn't give the others.
- **RPC:** `SOLANA_RPC_URL` must be a paid devnet endpoint (Helius or similar). The bot sends a few transactions a second per live game; the public endpoint rate-limits that.
- **Fees:** each key needs devnet SOL. The bot warns at 1 SOL and stops quoting at 0.2 SOL rather than fail halfway through a requote.
- **`pnpm bot:setup`** (run once, idempotent, after the deploy in `contracts/README.md`):
  1. `gusdc.initialize`, a treasury account;
  2. `feed.init_config(oracle)`;
  3. `swing.init_config(keeper, resolver = oracle, 500, 300)`;
  4. the backstop `create_trader(9, 0)`, then `perps.init_config(keeper, backstop)`;
  5. the house account `create_trader(1, 0)`, mint and `deposit` the vault (default $250,000 gUSDC);
  6. fund the backstop (default $50,000) and the house wallet's Swing float (default $50,000).

### 8.6 Safety

- **Quotes expire** (§8.3): a crash means an empty book within 30 s, not a stale one.
- **Pause switch:** `BOT_PAUSE=1`, or `pnpm bot:pause`, pulls every spline and Swing order and keeps the oracle and keeper running, so markets still resolve and settle.
- **The house can't be liquidated** (§8.3) and its loss per market is capped at `B`.
- **Stale venues:** a venue price older than 20 s is dropped from the median (§3); with fewer than two left the Feed halts and the house pulls its quotes.
- **The race it can lose:** a trader watching Polymarket can see a price move up to one oracle cycle (3 s) before the house requotes. The defences are the goal guard (scoring plays halt the Feed and the quotes before venues reprice), the spread widening with the last 10 s of movement, and the cap `Q`. On devnet with test money this is a cost we accept and measure (§8.7), not one we pretend away.
- **Only the oracle moves prices.** The house never quotes off its own book or last trade, so a trade can't move the price the house quotes at, and leverage can't be used to push it.

### 8.7 What it reports

- `GET /status` on a local port (`BOT_STATUS_PORT`, default 3101), read by the app's `/api/bot` route for the pages:
  - per game: the Feed's last publish and status, each venue's last price and age;
  - per market: the house's position, `u`, its realised and unrealised PnL, the last requote time;
  - per Swing window: the house's orders and net shares;
  - balances of the three keys and the vault.
- The pages show "Market maker offline" when the last requote is older than 30 s, and the Feed's age everywhere it shows the index.
- A line per action to stdout (JSON), so a recorded game can be replayed and the house's PnL checked against it.

### 8.8 As built (`bot/index.ts`, updated 2026-12-07)

Running on devnet. Where it differs from the plan above:
- **Setup** is `pnpm chain:setup` (`scripts/chain-setup.ts`), not `bot:setup`. It makes the oracle, keeper and house keys on first run in `~/.config/gameday` (outside the repo, Solana CLI format) and funds them with SOL from the admin. The vault got $200,000, the backstop $50,000 and the house wallet kept $750,000 for Swing escrow. `pnpm chain:mint <wallet> [dollars]` hands out gUSDC.
- **Venue prices** come from the app's `LiveHub` run in-process (the same pollers the site uses), and the Feed from `lib/sim/feed.ts` on its records, so the bot publishes exactly what the page computes.
- **One pass every 4 s** (`BOT_TICK_MS`) over every game: create what's missing (Feed, Perps market with its book account, the house spline), then the oracle (one play a pass while catching up, else a publish when the price moved 0.05¢ or 10 s passed, else a halt), the house spline, and the Swing windows of each result. The keeper's pass (funding every 60 s, triggers, liquidations, settlement) runs every 10 s off the last read.
- **Public devnet RPC:** routine transactions (publishes, requotes) are sent without simulation or confirmation polling, and the blockhash is reused for 20 s, to stay inside about 10 requests a second. For the same reason the house's quotes live 250 slots (about 100 s, `BOT_LIFESPAN_SLOTS`) instead of 75; with a paid RPC (`DEVNET_RPC_URL`) put it back to 75.
- **Warm-up:** no halts in the first 60 s of watching a game, while the venue pollers fill.
- **Swing windows** are made from kickoff (earlier by `SWING_LEAD_MIN`, for a demo) until late in the game, and not at half-time (`lib/model/swingHours.ts`: none from the 85th minute in soccer or the last 5 minutes of the NFL's 4th quarter). Each costs the keeper about 0.034 SOL of rent, about 1.2 SOL an hour for a soccer game. `SWING_RESULTS` limits which results get them.
- **The oracle sends readings, not a price.** Each publish carries every venue's price and read time; the program drops stale ones and takes the median (§3). When Polymarket or Kalshi isn't fresh the bot halts and logs which one ("no fresh Kalshi price").
- **The risk ladder,** each rung checked by the program and tried by simulation first, so a refused one costs nothing: below initial margin, `cancel_risky_orders`; below maintenance (half the initial), `liquidate` through the book; if the book can't take it, `backstop`; an account still under water once the backstop is spent is closed against the most profitable trader on the other side (`adl`).
- **The goal path** (`lib/server/goals.ts`): live games are read every 2 to 3 s from five sources; the first to show a new score wins. One transaction per Feed, sent to every RPC endpoint at once: the house's pre-goal quotes put back up, the `play`, up to two armed event triggers, then the quotes taken down. Each further trigger goes in its own transaction that puts the quotes up, fires it and pulls them, all or nothing: anyone may call `trigger_conditional`, so pre-goal quotes left standing between transactions would let a trigger armed after the goal was seen fire against them. A separate scan every 3 s (`PENDING_S`) keeps the list of armed triggers fresh, so a trigger armed a moment before the goal is in the bundle.
- **Quotes on a halt.** When a Feed halts the house pulls its quotes at once, so nobody closes against a price the venues have left. The quotes from before a price jump are kept for 3 minutes, because a scoreboard can show the goal behind the jump a minute or more late (ESPN was 70 s behind Polymarket on 2026-12-06); the goal's transaction reposts them for the triggers.
- **Every timing is from detection.** The bot can only measure from the moment a source first showed it the goal. Each goal is appended to `.cache/goals.jsonl` (source, seen at, sent, on chain, triggers fired and filled), and `pnpm goal:clock [game-id]` puts each one against ESPN's own wall-clock stamp for the scoring play, to give the sources' delay and goal to chain (a floor, never flattered). `pnpm goal:drill` measured 0.98 s from detection to the play on chain, and 1.26 s to both triggers filled, on 2026-12-07.
- **Swing rent comes back.** Once a decided window has paid out every holder and its book is empty, the keeper calls `close_window` and gets the window's rent back (§5, Rent).
- **SOL:** every 2 minutes the admin tops up the keeper (to 3 SOL below 0.5), oracle and house (to 1 SOL below 0.2), and logs when the admin itself runs low.
- **Status:** JSON on `http://127.0.0.1:3101` (`BOT_PORT`, 0 for none; `BOT_HOST=0.0.0.0` on a host): each game's Feeds (on chain and as computed), markets and windows, the goal record and the keys' SOL. `/health` answers 200 while a pass ran in the last minute and, with a game live, a price was published in the last 90 s, else 503; a host's health check restarts the bot on it. `BOT_ALERT_URL` (a Slack or Discord webhook) hears when health changes. The pages say "Market maker offline" when the Feed hasn't been published for 60 s (`STALE_FEED_S`), which is also when the program stops new opens.
- `pnpm chain:smoke <game-id>` trades once as a fresh wallet against the running house: deposit, a Perps buy and close, a TP placed and cancelled, a Swing buy.

### 8.8b In the browser before deploy

`lib/sim/house.ts` is the quote function of §8.3 and §8.4, pure and client-safe. The preview (§12) uses it with the house's position set to the opposite of the one trader's, so the page's book thins and skews the way the real one will. The bot imports the same file.

### 8.9 Later: a public vault

On devnet the house funds the vault. To let anyone deposit into it and share its PnL (Hyperliquid's HLP), the perps program would need a `Vault` account owning the house trader account, with `vault_deposit` and `vault_withdraw` minting and burning shares at the vault's value (collateral plus unrealised PnL at mark), and a withdrawal delay so depositors can't leave just before a goal. Not needed for the hackathon; listed so the design has room for it.

### 8.10 Other off-chain pieces

- **`lib/model/scenario.ts`** (client-safe): the scenario ticket. Before any perps order the ticket shows what happens to the position **if the home side scores next, if the away side scores next, and if nobody scores in the next 10 minutes**, with the liquidation that would follow where one would. It works from the current prices and the clock alone:
  - Soccer: fit remaining-goal rates for each side so that a Poisson model reproduces the current home, draw and away prices with the time left. Then price the three cases from that model.
  - NFL: fit a final-margin model, normal with mean μ and spread shrinking with the time left, to the current price. A touchdown moves μ by 7 points, a field goal by 3.
  - Shown as an estimate, never as a promise.
  - Checked against real games: the price chart's play markers already pair each big move with its play, so recorded games give the real jump sizes to compare against.
- **Kalshi entry:** a small form in Your bets to type in a Kalshi position (result, side, contracts, price paid). It's stored in the browser only, used only for lock sizing, and always labelled as entered by the user.
- **`/api/faucet`:** 100 gUSDC per wallet per day on devnet.
- **Replay:** in replay mode the oracle publishes the fixture's prices to a devnet Feed, so the whole loop can be demoed without a live game.
- **On the game pages** (Overview, Swing and Perps tabs; built now on a simulation, §12):
  - a **Swing** card: the live window and the next one, the price to beat against the live price, Up and Down prices from the book, a buy box, your shares and a countdown;
  - a **Perps** card: the order book, long and short with a leverage slider, the scenario ticket, the liquidation price (Phoenix's formula, `C + U_other + q(P - P_entry) = M_other + f_maint * |q| * P / L`), funding, TP/SL and event triggers ("close if they score");
  - the Feed's line on the existing chart, with each venue beside it.

## 9. Tests

The harness is LiteSVM or anchor-bankrun, which lets tests jump the clock and slots forward.

- **`book`:**
  - price-time priority;
  - each order kind;
  - expiry;
  - `match_limit`;
  - the three self-trade modes;
  - the 64-orders-per-side cap;
  - an incoming order that consumes the whole book;
  - a fuzz test of random orders against a simple reference matcher.
- **Feed:**
  - only the oracle publishes;
  - time and `seq` only move forward;
  - two venues are required;
  - Final can't be undone;
  - the history buffer wraps;
  - `play` only raises the score on the side that scored, increases `play_seq` and halts.
- **Swing:**
  - split and merge round trip;
  - all four match types;
  - a taker's excess escrow is refunded;
  - the fee matches the formula;
  - a tie (within 500 ppm) resolves 50/50, and 500 ppm either way resolves Up or Down;
  - a missing price resolves 50/50;
  - redeem;
  - all tokens redeemed means the vault is empty (the backing invariant).
- **Perps:**
  - margin at each tier;
  - initial margin with resting orders on both sides;
  - entry price through increase, reduce and flip;
  - a funding accumulator round trip;
  - mark as a median of three;
  - fills refused outside the price bounds;
  - TP/SL triggers;
  - spline-before-FIFO at the same price, with pro-rata fills;
  - a liquidation that improves health;
  - backstop;
  - ADL;
  - a goal-sized jump taking an account straight to tier 5;
  - settlement at 0 and at 1;
  - only reduce-only orders while Halted;
  - no liquidation while Halted, then liquidation on the first Live price;
  - each event trigger, including `NextScoreBy` cancelled when the other side scores first, and an order never firing on a play from before it was placed;
  - a covered account riding the price to 99¢ without being liquidated.
- **Scenario (TypeScript, `pnpm test`):**
  - soccer's three results;
  - the Poisson and margin models reproduce the current price before applying a score.
- **End to end on devnet:** a recorded game replayed through the oracle and the keeper, with Swing windows resolving, an event-triggered close on the goal and a liquidation after the goal guard lifts.

## 10. Scope, honestly

This is two order-book exchanges, a price feed and the bot that runs them (§8), and a faithful Phoenix copy is the largest part. The shared `book` crate keeps the matching work to one engine. The work is in this order, and the cut line is where things stop if time runs out:

1. **Days 1 and 2:** `book` crate and its tests, the Feed program (with scores, plays and the goal guard), and the oracle publishing to devnet.
2. **Day 3:** Swing, complete: split and merge, the book, resolution, redemption, and the house market maker.
3. **Days 4 and 5:** Perps core, then the features that make it Momentum's:
   - the FIFO book with limit, IOC, post-only and reduce-only orders;
   - cross margin, risk tiers, and isolated covered subaccounts;
   - mark and funding;
   - liquidation through the book, then backstop, with no liquidation while Halted;
   - settlement at full time;
   - conditional orders with event triggers (price TP/SL comes free with them);
   - the scenario ticket in the app, then the Perps card.
4. **Day 6:** an end-to-end run on a live game, the demo video and the write-up. The demo leads with a Swing call and a "close if they score" order firing on a goal.

**Cut line, in order:**
- Splines: the house quotes with FIFO limit orders instead.
- Double down as its own button (the Perps card does the same thing).
- ADL: the backstop absorbs everything.
- FOK.
- Kalshi entry.

Not cut: event triggers, covered accounts, the goal guard, the scenario ticket and one-tap trading (§11). They are the difference from Levr Bet and Perp.com.

Each is listed above as Phoenix does it, so it can be added back after the hackathon without redesigning anything.

**Out of scope:**
- Mainnet and real money: short-dated sports trading and leverage on it raise licensing questions. The gate is a verified build and an outside audit (top of this doc).
- A decentralised oracle: the route is a signer committee or Switchboard (§3, Trust).
- SOL and cbBTC as collateral.
- Maker rebates.
- Phoenix's referral and builder-fee programs.

## 11. One-tap trading: session keys

A goal reprices everything in seconds, so a Solflare popup on every order is too slow. One approval starts a session; after that each order is one tap.

### How it works

- **One Momentum trading account** for Swing and Perps: the Perps cross account (§6.3) also pays for Swing orders, so the session needs one deposit, not one per program. Swing's `place_order` takes its escrow from that account rather than the user's token account.
- **Starting a session** is one Solflare transaction:
  1. create a session key in the browser (Ed25519, WebCrypto, not extractable, kept in IndexedDB);
  2. one transaction, signed by Solflare: `create_session(session_key, expires, per_order_cap, total_cap)` and `deposit(amount)`.
- **Trading:** every Swing and Perps instruction accepts either the account's authority or a live session key as signer. The session key signs in the browser; a fee payer run by the server pays the network fee, so the session key holds no SOL.
- **What a session key can do:** place and cancel orders, set TP/SL and event triggers, split and merge, redeem into the trading account.
- **What it can't:** withdraw, fund an isolated account from outside the trading account, create or extend a session, or move funds to any other account.
- **Limits, checked on chain:** an expiry (1, 4 or 12 hours), a cap per order and a cap in total, both on the margin or cost the order adds. An order over a cap needs Solflare. The user can end the session at any time (`revoke_session`, Solflare signs).

### On chain

Either of two ways, decided when the programs are built:
- **MagicBlock's session-keys program** (`KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5`): a `SessionToken` account per session, checked with its `session_auth_or` macro in each instruction. Caps are added in our own `Session` account beside it.
- **Our own `Session` account**, PDA `["session", trader, session_key]`, with `expires`, `per_order_cap`, `total_cap` and `spent`. This is Phoenix's `position_authority` (§6.3) with an expiry and caps added.

### In this app now

The deployed programs have no session account yet, so on devnet one-tap uses Phoenix's `position_authority` (§6.3), and the one trading account is built (since the upgrade of 2026-12-03):
- **One account.** `swing.place_order_acct` takes a Swing order (IOC, FOK or market) from the cross account: the actor is the account's authority or its `position_authority`, a buy's cost is paid by CPI to `perps.swing_pay` (signed by the window's PDA, so only Swing can call it, and refused if it would leave the account below its initial margin), and a sale's proceeds go back by `perps.deposit_to`. The shares stay in the program, in the window's `SwingBalance` PDA (`["balance", market, owner]`), so they can only be sold or settled back into the account. `swing.settle`, open to anyone once a window is decided, pays a balance's winning shares and credits into the owner's cross account; the bot calls it for every holder. Errors: `Unauthorized`, `TakeOnly` (no resting orders from the account), `NotEnoughShares`, `WrongAccount`.
- An isolated account is opened with `perps.create_isolated(subaccount)`, which copies the cross account's authority and `position_authority`, so the session key can open, fund (`fund_isolated` accepts it) and trade it.
- **Rent and fees** are paid by a `payer` account on `create_trader`, `create_isolated`, `place_order_acct` (the balance) and `gusdc.faucet` (which now makes the wallet's token account itself). In the app that payer is Kora's fee payer (`kora/`, `app/api/relay`), which also pays every transaction's fee, so neither the wallet nor the session key holds SOL.
- turning one-tap on makes the key in the browser (`lib/client/session.ts`) and asks Solflare for one transaction: `perps.delegate(position_authority = session key)` on the cross account (created if needed) and on each existing isolated account;
- every order is then signed by the session key with no popup: Perps orders, cancels, TP/SL, event triggers, Swing buys and sales. The owner can also still sign orders itself (`Trade` accepts the authority or the `position_authority`). The caps (expiry, per order, total) are checked **only in the browser**, not on chain: a key taken from the browser could trade up to the account's whole margin until the expiry or until the owner revokes it (`delegate` to nobody). It still can't withdraw. The on-chain `Session` account above is what fixes this;
- `position_authority` can't withdraw, so the key can't move funds out; only deposits and withdrawals ask Solflare;
- in a replay the key signs practice orders against the simulation (§12).

## 12. The simulation (replays, and before deploy)

The Swing and Perps pages (`/game/[id]/swing`, `/game/[id]/perps`) are built and run today on a browser simulation of these rules, so the interface and the rules can be tried before devnet:
- `lib/sim/feed.ts` works out the Feed from the venues' live price lines exactly as §3 says: the median, the TWAP, the goal guard (halted from a scoring play until the venues agree within 8¢ for 10 s), halting when they're more than 8¢ apart, and play_seq from the scoreboard.
- `lib/sim/house.ts` is the bot's quote function (§8.3, §8.4), and `lib/sim/book.ts` lays its spline out as price levels, so the preview's book skews and thins against the trader's position the way the real house will.
- `lib/sim/exchange.ts` is the two programs and the keeper: Swing windows, price to beat, resolution and payout, Polymarket's fee; Phoenix's margin, tiers, entry price, funding, fees, TP/SL, liquidation price and liquidation; event triggers; covered isolated accounts; settlement at full time.
- `lib/model/scenario.ts` (the scenario ticket) is the client-safe piece §8 names, and will stay as it is.
- In a replay the TWAP is 4 s and windows 20 s, so a whole recorded game fits in a few minutes.
- The account holds test USDC from a faucet in the page. Everything is labelled a devnet preview; no real money moves.

Since 2026-12-03 live mode trades on the deployed programs (`lib/chain`, `components/trade/chainActions.ts`): the Feed, books, positions, orders, triggers and Swing holdings are read from devnet every 3 s and each action is a transaction. The simulation stays for replays (a recorded game can't move the real Feed) and as `NEXT_PUBLIC_CHAIN=off`.

## Sources

- MagicBlock session keys: `KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5`, the `session-keys` crate and its `session_auth_or` macro.
- Polymarket: [resolution](https://docs.polymarket.com/concepts/resolution), [Chainlink TWAP](https://docs.polymarket.com/market-data/chainlink-twap), [fees](https://docs.polymarket.com/trading/fees), [positions and tokens](https://docs.polymarket.com/concepts/positions-tokens), [maker rebates](https://docs.polymarket.com/developers/market-makers/maker-rebates-program), and a live market page, `polymarket.com/event/btc-updown-15m-<start>`.
- Phoenix: [perpetual futures](https://docs.phoenix.trade/phoenix/perpetual-futures.md), [mark price](https://docs.phoenix.trade/phoenix/margin-and-risk/mark-price.md), [price bounds](https://docs.phoenix.trade/phoenix/real-world-assets/mark-price-and-bounds.md), [funding](https://docs.phoenix.trade/phoenix/margin-and-risk/funding-rate.md), [margin maths](https://docs.phoenix.trade/phoenix/margin-and-risk/margin-math.md), [leverage tiers](https://docs.phoenix.trade/phoenix/margin-and-risk/leverage-tiers.md), [liquidations](https://docs.phoenix.trade/phoenix/margin-and-risk/liquidations.md), [entry price and PnL](https://docs.phoenix.trade/phoenix/margin-and-risk/entry-price-pnl.md), [order types](https://docs.phoenix.trade/phoenix/matching-engine/order-types.md), [FIFO book](https://docs.phoenix.trade/phoenix/matching-engine/fifo-order-book.md), [splines](https://docs.phoenix.trade/phoenix/matching-engine/spline-liquidity.md), [TP/SL](https://docs.phoenix.trade/phoenix/matching-engine/take-profit-stop-loss.md), [fees](https://docs.phoenix.trade/phoenix/matching-engine/fees.md), [accounts](https://docs.phoenix.trade/phoenix/collateral-and-accounts/accounts.md).
