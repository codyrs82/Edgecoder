# syntax=docker/dockerfile:1
# Zcash receiving node (deploy/fly/fly.zcash.toml; docs/zcash-treasury-runbook.md): zebrad, Zallet
# (viewing key only) and the EdgeCoder wallet service, in one image, run by entrypoint.sh.
# Build from the repo root: docker build -f deploy/zcash/Dockerfile .
#
# Real money is received here, so every artifact must be pinned and verified before the first deploy
# (owner approval):
# - zebrad: the official zfnd/zebra image. ZEBRA_IMAGE must be pinned by digest
#   (zfnd/zebra:<version>@sha256:<digest>, from `docker buildx imagetools inspect zfnd/zebra:<version>`).
# - Zallet: built from source at a release tag of github.com/zcash/wallet, checked against the
#   commit the tag points to (ZALLET_COMMIT); the build fails if they differ.
# - The wallet service: this repo's dist/, as in Dockerfile.server.
ARG ZEBRA_IMAGE=zfnd/zebra:latest
FROM ${ZEBRA_IMAGE} AS zebra

FROM rust:1-bookworm AS zallet
ARG ZALLET_TAG=unset
ARG ZALLET_COMMIT=unset
RUN apt-get update && apt-get install -y --no-install-recommends clang libclang-dev protobuf-compiler && rm -rf /var/lib/apt/lists/*
RUN test "$ZALLET_TAG" != unset && test "$ZALLET_COMMIT" != unset \
 && git clone --depth 1 --branch "$ZALLET_TAG" https://github.com/zcash/wallet /src/wallet \
 && test "$(git -C /src/wallet rev-parse HEAD)" = "$ZALLET_COMMIT" \
 && cargo install --locked --path /src/wallet/zallet --root /opt/zallet

FROM node:26.15.1-bookworm-slim@sha256:f0998f07e1c8e9b5a537a36d4ca451c4a396716763543034a03d417f437af702 AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=optional
COPY tsconfig.json ./
COPY src ./src
COPY scripts/copy-portal-assets.mjs ./scripts/
COPY packages/tokens/dist/tokens.css ./packages/tokens/dist/
RUN npm run build && npm prune --omit=dev --omit=optional

FROM node:26.15.1-bookworm-slim@sha256:f0998f07e1c8e9b5a537a36d4ca451c4a396716763543034a03d417f437af702 AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini curl && rm -rf /var/lib/apt/lists/*
COPY --from=zebra /usr/local/bin/zebrad /usr/local/bin/zebrad
COPY --from=zallet /opt/zallet/bin/zallet /usr/local/bin/zallet
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chmod=0755 deploy/zcash/entrypoint.sh /entrypoint.sh
EXPOSE 4320
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
