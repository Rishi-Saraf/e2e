---
'@e2e-dev/desktop': patch
---

Support toolbar pop-up menu buttons via `AXShowMenu`/`AXPress` with open menu surfacing in window snapshots, list bounded available option names on missing-option `selectOption` errors, and support selecting preset options on editable and non-editable macOS combo boxes (directing callers to `fill()` via `ACTION_FAILED` instead of `POLICY_DENIED` when no preset matches).
