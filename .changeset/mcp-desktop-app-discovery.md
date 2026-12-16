---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'e2e': patch
---

Add desktop app discovery (`list_apps` on `e2e mcp` backed by an optional `listApps` engine hook) and localized macOS app-name resolution with close-match suggestions.

```txt
list_apps {engine: "@e2e-dev/desktop", query: "계산기"}
```

See [`list_apps`](https://e2e.com/docs/reference/mcp#list_apps) and [Desktop app lookup](https://e2e.com/docs/reference/desktop#the-app-under-test).
