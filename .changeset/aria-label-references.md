---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByLabel()` matching both a control and a widget that references it through `aria-labelledby`. When a reference resolves, queries match its text and stop matching the widget's own `aria-label`. An empty reference no longer supplies its `title` as label text. Exact queries still match associated native labels, and a wrapping `<label>` now matches an input, select or textarea that has its own ARIA label.
