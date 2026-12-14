---
'@e2e-dev/web': patch
---

Customize a [test launch](https://e2e.com/docs/reference/context#launch) with `options`. Web accepts `viewport` and `dedicatedProcess`.

```ts
const bob = await launch({ name: 'bob', options: { dedicatedProcess: true } });
```
