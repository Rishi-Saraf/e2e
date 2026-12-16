---
'@e2e-dev/desktop': patch
---

Add `app.menu.items()` and `app.menu.click(path, options?)` to `@e2e-dev/desktop` for reading and clicking macOS app menu bar items with the menus closed and without moving the pointer.

```ts
const items = await app.menu.items();
await app.menu.click(['View', 'Scientific']);
```

See [app.menu](https://e2e.com/docs/reference/desktop#menu).
