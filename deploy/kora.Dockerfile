# Kora, the fee payer, for Railway or any Docker host. Builds kora-cli 2.0.5 from
# crates.io (several minutes), then runs it through scripts/kora.ts on $PORT with the
# relayer key from GAMEDAY_KEY_RELAYER. Set KORA_API_KEY here and in the app.
FROM rust:1-bookworm AS kora
RUN cargo install kora-cli --version 2.0.5 --locked

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 && rm -rf /var/lib/apt/lists/*
COPY --from=kora /usr/local/cargo/bin/kora /usr/local/bin/kora
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
ENV NODE_ENV=production
CMD ["pnpm", "kora"]
