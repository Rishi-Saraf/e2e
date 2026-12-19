---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `screen.tree()` and `getByLabel()` failing when a page stores its own data in a `labels` property of an element that is not a form control, such as `card.labels = ['urgent']` on a custom element.
