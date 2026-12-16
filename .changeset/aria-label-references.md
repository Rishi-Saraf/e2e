---
'@e2e-dev/dom': minor
'@e2e-dev/web': minor
'@e2e-dev/electron': minor
---

**Breaking:** Change `getByLabel()` to match the text that `aria-labelledby` references when any ID resolves. It stops matching the element's own `aria-label` and a referenced element's `title`. Exact queries still match native labels, including wrapping labels for inputs, selects and textareas with their own ARIA labels.

#### Migration

If a listbox with `aria-label="Terminal font"` references a button that displays `JetBrains Mono`, query the button's text to find the listbox.

```diff
- screen.getByLabel('Terminal font')
+ screen.getByLabel('JetBrains Mono')
```
