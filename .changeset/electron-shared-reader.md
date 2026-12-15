---
'@e2e-dev/electron': patch
'@e2e-dev/core': patch
'@e2e-dev/bidi': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`).

- Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
- `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).
