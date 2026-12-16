# syntax=docker/dockerfile:1.7
#
# Statecraft team server: one image, one volume, one port.
#
# The container runs scripts/local/stack.mjs --server, which supervises the
# Convex backend, the agent worker, the folder relay and the editor, and puts
# them all behind PORT (default 8080), routed by Host header. See
# docker-compose.yml and .env.example.

# --- The `statecraft` CLI. The worker shells out to it to build design systems.
FROM rust:1-bookworm AS cli
WORKDIR /src
COPY daemon daemon
# The CLI compiles in three files from outside daemon/.
COPY src/utils/tailwind/utilitySurface.json src/utils/tailwind/utilitySurface.json
COPY scripts/validate-ds-loader.mjs scripts/validate-ds-loader.mjs
COPY services/journey-worker/src/componentImport/componentExtensions.json services/journey-worker/src/componentImport/componentExtensions.json
RUN cd daemon \
 && cargo build --release --locked -p statecraft \
 && cp target/release/statecraft /statecraft \
 && cargo clean

# --- The bundle: editor, canvas, recorded backend functions, worker, relay.
FROM node:24-bookworm AS bundle
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG STATECRAFT_VERSION=docker
ENV STATECRAFT_VERSION=${STATECRAFT_VERSION}
# Also downloads and checksums the pinned backend binary into
# ~/.statecraft/local/bin, which the next stage copies.
RUN node scripts/local/build.mjs --out /bundle
# The backend's licence (FSL-1.1-Apache-2.0) travels with the binary. The
# release zip carries only the executable, so fetch LICENSE.md from the same tag.
RUN TAG="$(node -p "require('./scripts/local/backend.lock.json').tag")" \
 && REPO="$(node -p "require('./scripts/local/backend.lock.json').repo")" \
 && curl -fsSL "https://raw.githubusercontent.com/$REPO/$TAG/LICENSE.md" \
      -o "/root/.statecraft/local/bin/$TAG/LICENSE.md"

# --- Runtime.
FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/statecraftapp/statecraft" \
      org.opencontainers.image.description="Statecraft team server" \
      org.opencontainers.image.licenses="MIT"
# git: the worker clones repositories. python3/make/g++: native modules in the
# repositories it installs. unzip/curl: fnm.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl unzip python3 make g++ tini \
 && rm -rf /var/lib/apt/lists/*
# Design-system builds install a repository's dependencies with whichever
# package manager it uses, and its pinned Node if it pins one.
ENV COREPACK_HOME=/opt/corepack COREPACK_DEFAULT_TO_LATEST=0
RUN corepack enable && corepack install -g pnpm@11.23.0 yarn@4.18.0
ENV FNM_DIR=/opt/fnm
ARG FNM_VERSION=v1.39.0
RUN ARCH="$(dpkg --print-architecture)"; \
    case "$ARCH" in \
      amd64) F=fnm-linux.zip; SHA=7807664f39d39fc518da1c35ba0181e4b3267603c4b1dedeb4b5fc6ae440a224 ;; \
      arm64) F=fnm-arm64.zip; SHA=4eaff58b2c5bf30d0934027572dd0b5bbb60d2a1af309230b53662d4b1d45599 ;; \
      *) echo "unsupported: $ARCH"; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/Schniz/fnm/releases/download/${FNM_VERSION}/$F" -o /tmp/fnm.zip \
 && echo "$SHA  /tmp/fnm.zip" | sha256sum -c - \
 && unzip -o /tmp/fnm.zip -d /usr/local/bin && chmod +x /usr/local/bin/fnm && rm /tmp/fnm.zip
# The worker and relay run as separate unprivileged users. Repository builds
# execute the repository's code as `statecraft-worker`, so that user must not
# be able to read `/data` (secrets.json, the database) or the relay's
# environment (`FOLDER_RELAY_VERIFY_SECRET`). The launcher stays root and
# spawns each with its own uid/gid.
RUN useradd --system --uid 1500 --user-group --create-home --home-dir /home/statecraft-worker statecraft-worker \
 && useradd --system --uid 1501 --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin statecraft-relay \
 && mkdir -p /data /opt/fnm && chmod 700 /data \
 && chown -R statecraft-worker:statecraft-worker /opt/fnm /opt/corepack
COPY --from=cli /statecraft /usr/local/bin/statecraft
COPY --from=bundle /root/.statecraft/local/bin /opt/statecraft/backend
COPY --from=bundle /bundle /app
# Optional: Chromium for Trace's "trace from a web address". Off by default to
# keep the image small. Build with `--build-arg WITH_CHROMIUM=1` to include it.
# Without it, Trace says Chromium is missing, and pasting HTML still works.
ARG WITH_CHROMIUM=0
# STATECRAFT_DOCKER_IMAGE tells the worker it runs in this image, so the
# missing-Chromium message can name the WITH_CHROMIUM build argument.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    STATECRAFT_DOCKER_IMAGE=1
RUN if [ "$WITH_CHROMIUM" = "1" ]; then \
      node /app/worker/node_modules/playwright/cli.js install --with-deps chromium \
      && chmod -R a+rX /opt/ms-playwright \
      && rm -rf /var/lib/apt/lists/*; \
    fi
ENV STATECRAFT_BIN=/usr/local/bin/statecraft \
    STATECRAFT_BACKEND_BIN_DIR=/opt/statecraft/backend \
    STATECRAFT_WORKER_UID=1500 \
    STATECRAFT_WORKER_GID=1500 \
    STATECRAFT_WORKER_HOME=/home/statecraft-worker \
    STATECRAFT_RELAY_UID=1501 \
    STATECRAFT_RELAY_GID=1501 \
    PORT=8080
EXPOSE 8080
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/stack.mjs", "--server", "--bundle", "/app", "--data-dir", "/data"]
