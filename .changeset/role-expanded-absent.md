---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Fix `getByRole(role, { expanded: false })` matching non-expandable controls (such as plain buttons) on Electron, desktop, and mobile targets.
