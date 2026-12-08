# The bot (oracle, keeper, house) for Railway or any Docker host. One replica only:
# two bots would publish over each other. Keys and settings come from variables
# (see deploy/README.md). Run it outside the US: Jupiter refuses US IPs.
FROM node:22-bookworm-slim
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
ENV NODE_ENV=production
# The status page listens on the container's PORT (Railway sets it) for the health check;
# the service needs no public domain, so nothing is exposed. A bot stuck for 5 minutes exits
# and the restart policy starts a new one.
ENV BOT_HOST=0.0.0.0 BOT_EXIT_AFTER_S=300
CMD ["pnpm", "bot"]
