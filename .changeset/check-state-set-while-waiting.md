---
'@e2e-dev/web': patch
---

Fix `check()` and `uncheck()` reversing a state the app set while the action waited for the control to become actionable, such as a disabled box the app checks and then enables. The action now reads the state again just before the click and clicks nothing when it already matches.
