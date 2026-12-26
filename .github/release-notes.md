## Highlights in v3.1.2

### Multi-provider LLM registry for server-side runs
- Added support for **Anthropic**, **OpenAI**, **OpenRouter**, and **Ollama** (plus custom OpenAI-compatible endpoints) via `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, and provider-specific env vars.
- Surfaced the active server provider and model on **Account → Integrations** and **Server setup**.

### Performance & runtime improvements
- Dropped `@babel/standalone` from the frontend bundle in favour of `@babel/parser`, lazy-loaded routes, and optimised canvas and Vue rendering.
- Multiplexed `/api/sync` WebSockets, lazy-loaded `/api/yjs` rooms, and moved to a persistent NDJSON state validator.
- Cached SQLite statements, batched `_doc_blobs`, added WebSocket inverted indexes and database indexes.
- Added repo bundler detection, staged design-system bundles for sub-second publishes, cached worker Babel transforms, and pooled Playwright instances.

### Build isolation & resource limits
- Added optional per-build Linux `prlimit` caps (`STATECRAFT_BUILD_MAX_MEMORY_MB`, `STATECRAFT_BUILD_MAX_CPU_SECONDS`, `STATECRAFT_BUILD_MAX_FILE_MB`, `STATECRAFT_BUILD_MAX_PROCS`).
- Added an optional decoupled build-runner Compose overlay (`deploy/docker-compose.runner.yml`) that isolates untrusted repository builds in a separate container with Docker cgroup limits and no access to `/data`.
- Surfaced build-runner mode and active caps on **Server setup**.

### Open-source architecture & contributor ergonomics
- Added `ARCHITECTURE.md`, `CODE_OF_CONDUCT.md`, GitHub issue/PR templates, a no-Rust frontend development guide in `CONTRIBUTING.md`, and Windows/WSL2 guidance in `README.md`.
- Moved the 5 embedded JS bundles (`*_embedded/*.mjs`) to build-time generation (`npm run build:embedded` / `daemon/core/build.rs`) and removed them from Git.
- Renamed internal `convex` modules, directory, and environment variables (`backend/`, `VITE_BACKEND_URL`, `BACKEND_URL`, `BACKEND_SITE_URL`, `BACKEND_SERVICE_TOKEN`).
- Split monolithic Rust CLI and bundler files into focused submodules.

## Upgrade note

Update the team server and each computer's `statecraft` CLI / desktop app together so both sides use the v3.1 backend protocol.
