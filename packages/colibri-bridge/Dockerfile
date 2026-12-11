# Builds the bridge in the monorepo (it depends on the workspace SDK) and
# ships a Bun runtime with the bundled CLI.
FROM node:22-slim AS builder

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /build

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/colibri-bridge packages/colibri-bridge
COPY packages/sdk packages/sdk
COPY packages/tsconfig packages/tsconfig
COPY patches patches

RUN pnpm install --frozen-lockfile --filter @roomy/colibri-bridge... --ignore-scripts

RUN pnpm --filter @roomy-space/sdk build

RUN npm install -g bun@1.3.14

WORKDIR /build/packages/colibri-bridge

RUN bun build src/cli.ts --target=bun --outdir=dist --minify

FROM oven/bun:1.3.14

WORKDIR /app

COPY --from=builder /build/packages/colibri-bridge/dist ./dist

ENV DATA_DIR=/data
VOLUME ["/data"]

ENTRYPOINT ["bun", "dist/cli.js"]
CMD ["serve"]
