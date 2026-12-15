---
'@e2e-dev/desktop': patch
---

Fix macOS `press` silently succeeding when a shortcut menu item is disabled in a background app (now fails with `ACTION_FAILED`).
