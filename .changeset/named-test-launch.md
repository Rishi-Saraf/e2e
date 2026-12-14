---
'e2e': patch
'@e2e-dev/core': patch
---

Use the [launch fixture](https://e2e.com/docs/reference/context#launch) to open another configured target in a test. Give each client a unique name so conditional launches keep the same replay keys.

```ts
test('chat', { targets: ['web'] }, async ({ context: alice, launch }) => {
  const bob = await launch({ name: 'bob' });
  const phone = await launch({ name: 'buyer', target: 'ios' });
});
```

The runner handles cancellation and cleanup. In standalone scripts, each `launch(engine, { name })` from `@e2e-dev/core` starts an independent worker. Engines can implement `forLaunch(options)` to configure individual launches.
