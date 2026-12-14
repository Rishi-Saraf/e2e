---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

Customize a [test launch](https://e2e.com/docs/reference/context#launch) with `options`. Web accepts `viewport` and `dedicatedProcess`. Mobile accepts a local `device`.

```ts
const bob = await launch({ name: 'bob', options: { dedicatedProcess: true } });
```
