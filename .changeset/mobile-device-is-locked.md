---
'@e2e-dev/mobile': patch
---

Add `context.isLocked()` to read whether an Android phone or tablet or an iOS simulator screen is locked without changing device state.

```ts
await context.lock();
expect(await context.isLocked()).toBe(true);
```

See [context.isLocked](https://e2e.com/docs/reference/mobile#islocked).
