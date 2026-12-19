---
'@e2e-dev/decision': patch
---

Let `decisionFilter` judge diffs up to 450 kB when you enable Jev's long context.

```ts
decisionFilter({
  model: typeSafeAi.decisionModel('jev-latest'),
  providerOptions: { typesafe: { longContext: true } },
});
```

See [Test filters](https://e2e.com/docs/filters).
