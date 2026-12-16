---
'@e2e-dev/desktop': patch
---

Support toolbar pop-up menu buttons via `AXShowMenu`/`AXPress` with open menu surfacing in window snapshots, list bounded available option names on missing-option `selectOption` errors on macOS and Windows, and support selecting preset options on editable and non-editable combo boxes (failing with `ACTION_FAILED`, and suggesting `fill()` for editable macOS combo boxes, instead of `UNSUPPORTED_CAPABILITY` or agent `POLICY_DENIED` when no preset matches or no dropdown list exists).
