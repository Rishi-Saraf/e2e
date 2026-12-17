---
'@e2e-dev/mobile': patch
---

Add `locator.scrollIntoView()` and agent `scroll_to` by node ID on mobile devices. When an element is clipped at the edge of its scroll container, the engine drags it toward the middle.

```ts
await screen.getByTestId('row').scrollIntoView();
```

See [Mobile scrolling](https://e2e.com/docs/reference/mobile#scrolling).
