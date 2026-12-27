## Highlights in v3.4.0

### CodeMirror 6 `CodePanel` & Formatting
- Replaced `react-simple-code-editor` with a Chalk/Iron-native **CodeMirror 6** editor featuring unified Yjs undo/redo, cursor-preserving external sync, JSX & Vue syntax support, on-demand `Cmd+F` search, clickable jump-to-line errors, and design-system-aware component/prop/token autocomplete.
- Added always-visible titlebar actions for **Word Wrap**, **`data-pid`-safe lazy-loaded Prettier Format**, **Copy**, and **Open in IDE / Reveal in Finder**.

### Debugging & Runtime Error Loop
- Added sanitized end-to-end stack trace and React/Vue component-stack capture across canvas frames, editor error cards, backend render status, and daemon `_status.md`, stripping query tokens and capping payload size.
- Built a Sucrase-based `StateLiveProvider` and expanded runtime error hints for minified React errors, missing contexts/providers, invalid element types, hook loops, and Vue render errors.

### Handoff, Canvas, Inspector & Onboarding Ergonomics
- Added an **inline write-back diff viewer** (`DiffViewer`) during local handoff review, scoped remembered target folders with durable root authorization, in-modal scope switching (`<HandoffScopeField>`), and local IDE launching.
- Added safe external JSX/Vue clipboard paste with synchronous `BANNED_GLOBALS` validation, curated native HTML attribute schemas in the Inspector, per-row prop clear `×`, `+ Add prop`, interactive `VariantClassesEditor`, and `✦ Attach to chat`.
- Added local-mode BYO LLM key / Ollama and direct `statecraft.yaml` onboarding fallbacks, and retired legacy `src/App.css` and `src/index.css`.

