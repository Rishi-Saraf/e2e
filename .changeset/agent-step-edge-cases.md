---
'@e2e-dev/core': patch
'e2e': patch
---

Fix edge cases in agent `params`, `scroll_to`, `attachScreenshot`, and large tool results.

- Allow shared non-cyclic objects in agent `params` (e.g. `{ billing: address, shipping: address }`).
- Scope `scroll_to` on a container id (`#n42`) to that list instead of matching text elsewhere on screen.
- Number duplicate `attachScreenshot` labels (`evidence-2.png`) instead of overwriting earlier images.
- Truncate object tool results over 16 KiB instead of failing unless `toModelOutput` is set.
