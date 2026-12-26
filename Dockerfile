# syntax=docker/dockerfile:1.7
#
# Statecraft team server: one image, one volume, one port.
#
# The container runs scripts/local/stack.mjs --server, which runs the MIT
# SQLite + HTTP/WS backend, supervises the agent worker and folder relay, and
# serves the editor and canvas behind PORT (default 8080), routed by Host
# header. See docker-compose.yml and .env.example.

# --- The bundle: embedded JS bundles, editor, canvas, bundled MIT backend, worker, relay.
FROM node:26-bookworm AS bundle
WORKDIR /src
COPY package.json package-lock.json ./
COPY services/journey-worker/package.json services/journey-worker/package-lock.json ./services/journey-worker/
RUN npm ci --no-audit --no-fund \
 && npm --prefix services/journey-worker ci --no-audit --no-fund
COPY . .
ARG STATECRAFT_VERSION=docker
ENV STATECRAFT_VERSION=${STATECRAFT_VERSION}
RUN npm run build:embedded \
 && node scripts/local/build.mjs --out /bundle

# --- The `statecraft` CLI. The worker shells out to it to build design systems.
FROM rust:1-bookworm AS cli
WORKDIR /src
COPY daemon daemon
# Copy build-time generated embedded JS bundles from the Node stage.
COPY --from=bundle /src/daemon/core/src/build_driver_embedded/build_driver.mjs daemon/core/src/build_driver_embedded/build_driver.mjs
COPY --from=bundle /src/daemon/core/src/bundle_load_check_embedded/bundle_load_check.mjs daemon/core/src/bundle_load_check_embedded/bundle_load_check.mjs
COPY --from=bundle /src/daemon/core/src/render_check_embedded/render_check.mjs daemon/core/src/render_check_embedded/render_check.mjs
COPY --from=bundle /src/daemon/core/src/state_validator_embedded/state_validator.mjs daemon/core/src/state_validator_embedded/state_validator.mjs
COPY --from=bundle /src/daemon/core/src/validator_embedded/validator.mjs daemon/core/src/validator_embedded/validator.mjs
# The CLI compiles in four files from outside daemon/.
COPY src/utils/tailwind/utilitySurface.json src/utils/tailwind/utilitySurface.json
COPY src/adapters/host-peers.json src/adapters/host-peers.json
COPY scripts/validate-ds-loader.mjs scripts/validate-ds-loader.mjs
COPY services/journey-worker/src/componentImport/componentExtensions.json services/journey-worker/src/componentImport/componentExtensions.json
RUN cd daemon \
 && cargo build --release --locked -p statecraft \
 && cp target/release/statecraft /statecraft \
 && cargo clean

# --- Runtime.
FROM node:26-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/statecraftapp/statecraft" \
      org.opencontainers.image.description="Statecraft team server" \
      org.opencontainers.image.licenses="MIT"
# git: the worker clones repositories. python3/make/g++: native modules in the
# repositories it installs. curl/ca-certificates: volta and HTTPS git fetches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl unzip python3 make g++ tini \
 && rm -rf /var/lib/apt/lists/*
# Design-system builds install a repository's dependencies with whichever
# package manager it uses, and its pinned Node via Volta (BSD-2-Clause) if it pins one.
ENV COREPACK_HOME=/opt/corepack COREPACK_DEFAULT_TO_LATEST=0
RUN corepack enable && corepack install -g pnpm@11.23.0 yarn@4.18.0
ARG VOLTA_VERSION=2.0.2
RUN ARCH="$(dpkg --print-architecture)"; \
    case "$ARCH" in \
      amd64) F="volta-${VOLTA_VERSION}-linux.tar.gz"; SHA=6cec054c911fb925b629a09455775af6e95dc0f5694a4c28b63979ab9ef18037 ;; \
      arm64) F="volta-${VOLTA_VERSION}-linux-arm.tar.gz"; SHA=1eb92f8b711753aa576352b2e580b2f3fdadeab8664929ca1da3d0de65448517 ;; \
      *) echo "unsupported: $ARCH"; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/volta-cli/volta/releases/download/v${VOLTA_VERSION}/$F" -o /tmp/volta.tar.gz \
 && echo "$SHA  /tmp/volta.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/volta.tar.gz -C /usr/local/bin volta volta-shim volta-migrate \
 && chmod +x /usr/local/bin/volta /usr/local/bin/volta-shim /usr/local/bin/volta-migrate \
 && rm /tmp/volta.tar.gz
# The worker, the relay and repository builds run as separate unprivileged
# users. Builds run the repository's own code as `build-<uid>`, one account for
# each workspace, up to 2000. They can read neither `/data` (secrets.json, the
# database, the worker's clones), each other's files, nor the worker's or
# relay's environment. The launcher and the build runner stay root and start
# each with its own uid/gid.
RUN useradd --system --uid 1500 --user-group --create-home --home-dir /home/statecraft-worker statecraft-worker \
 && useradd --system --uid 1501 --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin statecraft-relay \
 && seq 20000 21999 | awk '{print "build-" $1 ":x:" $1 ":" $1 "::/nonexistent:/usr/sbin/nologin"}' >> /etc/passwd \
 && seq 20000 21999 | awk '{print "build-" $1 ":x:" $1 ":"}' >> /etc/group \
 && chmod 700 /home/statecraft-worker \
 && mkdir -p /data && chmod 700 /data \
 && chmod -R a+rX /opt/corepack
COPY --from=cli /statecraft /usr/local/bin/statecraft
COPY --from=bundle /bundle /app
# Optional: Chromium for Trace's "trace from a web address". Off by default to
# keep the image small. Build with `--build-arg WITH_CHROMIUM=1` to include it.
# Without it, Trace says Chromium is missing, and pasting HTML still works.
ARG WITH_CHROMIUM=0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    STATECRAFT_DOCKER_IMAGE=1 \
    STATECRAFT_NODE_AUTO_FETCH=1
RUN if [ "$WITH_CHROMIUM" = "1" ]; then \
      node /app/worker/node_modules/playwright/cli.js install --with-deps chromium \
      && chmod -R a+rX /opt/ms-playwright \
      && rm -rf /var/lib/apt/lists/*; \
    fi
ENV STATECRAFT_BIN=/usr/local/bin/statecraft \
    STATECRAFT_WORKER_UID=1500 \
    STATECRAFT_WORKER_GID=1500 \
    STATECRAFT_WORKER_HOME=/home/statecraft-worker \
    STATECRAFT_RELAY_UID=1501 \
    STATECRAFT_RELAY_GID=1501 \
    STATECRAFT_BUILD_UIDS=20000-21999 \
    PORT=8080
EXPOSE 8080
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/stack.mjs", "--server", "--bundle", "/app", "--data-dir", "/data"]
