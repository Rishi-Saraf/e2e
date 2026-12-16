---
'@e2e-dev/desktop': patch
---

Fix reading macOS menu bar status items for non-Dock system agents such as Control Center (`com.apple.controlcenter` with `attach: true`), which previously returned no status items.
