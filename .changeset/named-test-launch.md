---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Use the [launch fixture](https://e2e.com/docs/reference/context#launch) for additional users in a test. Each user needs a unique name so conditional launches keep the same replay keys. Use `target` to open another configured target in the same test.

#### Migration

```diff
- test('chat', async ({ context: alice }) => {
-   const bob = await alice.create();
+ test('chat', async ({ context: alice, launch }) => {
+   const bob = await launch({ name: 'bob' });
+   const phone = await launch({ name: 'buyer', target: 'ios' });
  });
```

The runner handles cancellation. Standalone `launch()` from `@e2e-dev/core` still returns a context with `create()`. Engines can implement `forLaunch(options)` to configure individual launches.
