---
'e2e': patch
---

Fix `toEqual`, `toMatchObject`, and `toHaveProperty` accepting a `Set` or `Map` whose entries do not pair up one-to-one. Each entry now needs its own match in the other collection, in any order.

This departs from Jest and Vitest, where one entry can match several, so an assertion that relied on that now fails:

```ts
expect(new Set([{ sku: 'A' }, { sku: 'A' }])).toEqual(new Set([{ sku: 'A' }, { sku: 'B' }])); // passed before, fails now
```
