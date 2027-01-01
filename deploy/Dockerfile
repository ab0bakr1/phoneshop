# One image for the API, the web app and the migration job. Build from the repository root.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm i -g pnpm@9.15.9
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages packages
COPY apps/api apps/api
COPY apps/web apps/web
COPY apps/mobile/package.json apps/mobile/package.json
RUN pnpm install --frozen-lockfile --filter "@phoneshop/api..." --filter "@phoneshop/web..."
RUN pnpm --filter @phoneshop/shared build && pnpm --filter @phoneshop/api build && pnpm --filter @phoneshop/web build \
  && chown -R node:node apps/web/.next
ENV NODE_ENV=production
USER node
