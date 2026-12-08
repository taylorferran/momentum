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
pnpm bot                                               # port 3101, status and /health, stays private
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

Add `KORA_API_KEY`, `JUP_API_KEY` and `SOLANA_RPC_URL` (a Helius URL carries its key)
as **Sensitive**, for Production and Preview: Vercel then never shows the value again,
to anyone. An existing variable can't be switched; delete it and add it again.

To deploy from this folder rather than from git, `vercel deploy --prod`: `.vercelignore`
keeps `.env`, keys and caches out of the upload (Vercel's own defaults would send `.env`).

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

### Staying up

- **Health check.** `deploy/railway.bot.json` points Railway's health check at the bot's
  `/health`, on the port Railway gives it (`PORT`; the Dockerfile sets `BOT_HOST=0.0.0.0`).
  It answers 503 when no pass ran in the last minute, or a game is live and no price was
  published for 90 s. Railway uses it to hold back a deploy that doesn't come up.
- **Restarts.** The restart policy is `ALWAYS`, so a crash restarts the bot. A bot that is up
  but stuck exits by itself after 5 minutes unhealthy (`BOT_EXIT_AFTER_S=300`, set in the
  Dockerfile) and is restarted the same way.
- **Alerts.** Set `BOT_ALERT_URL` to a Slack or Discord incoming webhook: it is told when the
  bot turns unhealthy, when it recovers and when it restarts itself.
- **What traders see.** A Feed with no price for 60 s shows as "Market maker offline" on the
  Swing and Perps pages, and the Perps program opens no new positions against it.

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
| `SWING_LEAD_MIN` | Optional: minutes before kickoff that Swing windows open (0: at kickoff) |
| `BOT_ALERT_URL` | Optional: a Slack or Discord webhook for health alerts |

Leave `BOT_DRILL` unset.

**kora**

| Variable | Value |
|---|---|
| `GAMEDAY_KEY_RELAYER` | `~/.config/gameday/relayer.json` |
| `KORA_RPC_URL` | Your Helius devnet URL (one URL) |
| `KORA_API_KEY` | A long random string (`openssl rand -hex 32`); the same value goes in Vercel. Kora refuses every request without it |

**Vercel**: `KORA_URL` = Kora's Railway domain (`https://…up.railway.app`),
`KORA_API_KEY` = the same string.

### The demo market

`/demo-market` lets anyone start a game and make either team score. The bot owns that
game, so the site must reach the bot: give the bot service a public domain, set
`BOT_GAMES` to include `demo`, and set `DEMO_KEY` (a long random string) on the bot and
in Vercel, with `BOT_URL` in Vercel set to the bot's domain. On a Mac, a second tunnel to
port 3101 does the same. Each new demo game costs the admin about 0.6 SOL of rent.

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
