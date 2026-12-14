---
'e2e': minor
---

**Breaking:** Remove `--artifacts <dir>` from `e2e run` and `e2e explore`, and deprecate `e2e mcp --headless`.

#### Migration

```diff
- npx e2e run --artifacts out/artifacts
+ npx e2e run --output out
```

`e2e mcp --headless` now warns on stderr and will be removed no earlier than April 1, 2027.
