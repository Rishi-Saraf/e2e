---
'@e2e-dev/desktop': patch
---

Allow `screen.keyboard.type()` and the agent's untargeted `type` (with `replace: false`) to type into focused read-only controls (such as Terminal.app) and windows with no focused editable field (such as Calculator).

Calls with `replace: true` still fail with `ACTION_FAILED` unless the focused control is an editable text field, so select-all and delete never reach a button, list, or read-only terminal.
