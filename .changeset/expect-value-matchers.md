---
'e2e': patch
'@e2e-dev/core': patch
---

Add `toThrow`, `toStrictEqual`, `toContainEqual`, `toBeInstanceOf`, `expect.closeTo`, `.resolves`, and `.rejects` to `expect()`.

```ts
await expect(loadOrder(-1)).rejects.toThrow('no such order');
expect(result).toStrictEqual({ total: expect.closeTo(19.99, 2) });
```

See [Value matchers](https://e2e.com/docs/reference/expect#value-matchers).
