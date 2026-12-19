---
"@e2e-dev/dom": patch
---

Fix `isVisible()`, `toBeVisible()`, and `screen.tree()` treating a `display: contents` element that wraps a `<slot>` in a web component, such as a toolbar, as hidden when the slotted content is visible.
