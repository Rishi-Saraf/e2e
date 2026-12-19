---
'e2e': patch
---

Add `--selection` to `e2e list` and `e2e run` so CI can pass in the test files it picked from a pull request's diff.

```sh
echo '{"include":["tests/login.e2e.ts"]}' > selection.json
npx e2e run --selection selection.json
```

See [Use a selection from CI](https://e2e.com/docs/filters#use-a-selection-from-ci) for the CLI and the `selection` option on `list()` and `run()`.
