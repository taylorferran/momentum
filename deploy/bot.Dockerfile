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
# The status page stays on 127.0.0.1 inside the container; nothing is exposed.
CMD ["pnpm", "bot"]
