# Running the bot and Kora

The site goes on Vercel; the bot and Kora run all the time, so they go on a machine
that keeps a process up: a Mac left on (below) or Railway (the files here set up two
Railway services from this repo).

## On a Mac, through a Cloudflare tunnel

The bot only talks out, so it needs nothing public. Kora must be reachable from
Vercel's `/api/relay`, so a tunnel puts it on a public https address.

```bash
brew install cloudflared
# .env: JUP_API_KEY, SOLANA_RPC_URL (mainnet), DEVNET_RPC_URL, KORA_API_KEY (openssl rand -hex 32)
pnpm kora                                              # port 3102
pnpm bot                                               # port 3101, status only, stays private
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:3102
caffeinate -ims                                        # keep the Mac awake
```

The quick tunnel prints a `https://<words>.trycloudflare.com` address: that is
`KORA_URL` in Vercel, with the same `KORA_API_KEY`. Kora refuses any request without
the key (401). A quick tunnel's address changes every time cloudflared restarts, so
for a long run use a named tunnel on a domain in your Cloudflare account, which keeps
one address:

```bash
cloudflared tunnel login
cloudflared tunnel create momentum-kora
cloudflared tunnel route dns momentum-kora kora.<your-domain>
cloudflared tunnel run --url http://127.0.0.1:3102 momentum-kora
```

The Mac's IP must be outside the US and South Korea (Jupiter refuses them). Keep it
on power, with sleep off in Energy settings as well as `caffeinate`.

## Vercel (the site)

| Variable | Value |
|---|---|
| `KORA_URL` | The tunnel's or Railway's https address for Kora |
| `KORA_API_KEY` | The same string Kora has |
| `JUP_API_KEY` | Jupiter's key |
| `SOLANA_RPC_URL` | A **mainnet** URL (World is read from mainnet) |

Settings, Functions, Function Region: a European region such as `lhr1` or `fra1`,
since Jupiter refuses requests from US servers and the default region is in the US.
`NEXT_PUBLIC_DEVNET_RPC_URL` is optional and goes into the browser's code, so any key
in it is public.

## On Railway

### 1. Services

In a Railway project, add the GitHub repo twice: one service **bot**, one **kora**.
For each, in Settings:

- **Config file path**: `deploy/railway.bot.json` for the bot, `deploy/railway.kora.json` for Kora.
- **Region**: Europe (Jupiter refuses US and South Korean IPs, and the bot reads Polymarket through it).
- **Replicas**: 1. Two bots would publish over each other.

Kora also needs a public domain (Settings, Networking, Generate Domain). The bot needs none.

### 2. Variables

Keys are the JSON arrays from your key files (`cat ~/.config/gameday/oracle.json`).
Paste them as Railway variables; never commit them.

**bot**

| Variable | Value |
|---|---|
| `GAMEDAY_KEY_ORACLE`, `GAMEDAY_KEY_KEEPER`, `GAMEDAY_KEY_HOUSE` | `~/.config/gameday/<role>.json` |
| `ADMIN_KEY` | `~/.config/solana/id.json` (makes each game's Feeds and markets, tops up the others) |
| `DEVNET_RPC_URL` | Your Helius devnet URL, then `,https://api.devnet.solana.com` as a fallback |
| `SOLANA_RPC_URL` | A **mainnet** URL (World is read from mainnet) |
| `JUP_API_KEY` | Jupiter's key |
| `BOT_GAMES` | Optional: the game ids to run. Unset: live games and those within 2 hours |
| `SWING_LEAD_MIN` | Optional: minutes before kickoff that Swing windows open (15) |

Leave `BOT_DRILL` unset.

**kora**

| Variable | Value |
|---|---|
| `GAMEDAY_KEY_RELAYER` | `~/.config/gameday/relayer.json` |
| `KORA_RPC_URL` | Your Helius devnet URL (one URL) |
| `KORA_API_KEY` | A long random string; the same value goes in Vercel |

**Vercel**: `KORA_URL` = Kora's Railway domain (`https://…up.railway.app`),
`KORA_API_KEY` = the same string.

### 3. Before the admin key leaves your machine

`ADMIN_KEY` is also the programs' upgrade authority: whoever holds it can replace
them. Move the upgrade authority to a key that stays on your machine first:

```bash
solana-keygen new -o ~/.config/solana/upgrade.json
for p in 84RWTE3Xw1a8LCrPwKzzbWAR4adJc6tKqw8uDRdFTRd5 Pui25hqNnTZ8sdGA6GBw11665xsv5YSo9nWowdRJvoq H7VW6T8jsuyPAbmxYUwvZ1KAkCGCg5qtDehuCQ2AsSPT CCPm6x1yEfSi3GWrwXVJr81K68BdXoE7yh2b3hpVBgwg; do
  solana program set-upgrade-authority $p --new-upgrade-authority ~/.config/solana/upgrade.json --skip-new-upgrade-authority-signer-check --url devnet
done
```

Upgrades are then deployed with `--upgrade-authority ~/.config/solana/upgrade.json`.

### 4. Only one bot

Stop the bot and Kora on your machine before the Railway ones start, or both will
publish and quote at once.
