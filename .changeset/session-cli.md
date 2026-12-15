---
'e2e': patch
'@e2e-dev/web': patch
---

Add `e2e session` so you can drive a live app from the terminal and collect test lines, and `e2e-web session` so you can run Playwright CLI 0.1.26 commands and flags with Playwright's own permissions.

```sh
npx e2e session open
npx e2e session snapshot
npx e2e session close
```

See [terminal sessions](https://e2e.com/docs/reference/cli#e2e-session) and [browser commands](https://e2e.com/docs/reference/web#e2e-web-session).
