---
'@e2e-dev/core': patch
---

Add an optional `found` field to the `scrollIntoView` locator action. `scrollUntilVisible()` and the agent's `scroll_to` set it to `'read'` or `'scrolled'` depending on whether the element matched before or after scrolling, while `locator.scrollIntoView()` leaves it unset.

```ts
{ kind: 'scrollIntoView', found: 'scrolled' }
```

See [Locator actions](https://e2e.com/docs/reference/engine#locator-actions).
