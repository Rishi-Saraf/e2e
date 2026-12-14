---
'@e2e-dev/electron': patch
---

Improve `fill`, `check`, `selectOption`, and `setInputFiles` on `@e2e-dev/electron` (label targets, `contenteditable`, `ElementInternals` switches, focus-reordered selects, and `webkitdirectory` directory uploads).

In-memory uploads now have no disk path (`webUtils.getPathForFile()` returns `""`); pass a file path when the app needs a disk-backed file.
