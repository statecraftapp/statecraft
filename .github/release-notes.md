## Highlights in v3.2.0

### Redesigned Trash UX
- Moved Trash out of the Projects header into a quiet `Active | Trash` segmented switcher in the filter toolbar, displaying trashed projects inline with a live count.
- Replaced oversized, layout-shifting Trash banners on the Projects screen with a compact single-line `StatusStrip` (collapsing multiple disk-delete batches into one bar) and zero banners on normal moves to Trash.
- De-escalated the `Move project to Trash` confirmation dialog to a neutral action, reserving red danger styling strictly for irreversible `Delete for good` and `Empty Trash`.
- Added inline `Restore` buttons per row and an `Empty Trash` action in Trash, and hid the in-editor `FrameTrash` footer when empty.

### Storage, daemon & security fixes
- Derived the bundle upload ceiling from `STATECRAFT_BUNDLE_*_MAX_MB` and cleaned up stale limit hints.
- Updated `notify-debouncer-full` to use `RecommendedCache` on macOS and Linux.
- Upgraded `jsdom` to 31 (`parse5` security fix), `notify` to 9, `getrandom` to 0.4, `nix` to 0.31, `directories` to 6.0, and tuned Dependabot + CI security audits (`cargo audit`).

### Documentation & CI polish
- Fixed Server Setup OAuth URLs/scopes, extension release environment docs, UI guides, worker agent prompts, manifest keys, and CLI/daemon hints.
- Built embedded bundles before CI tests and fixed a race in the multi-asset upload mock test.
