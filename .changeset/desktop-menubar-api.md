---
'@e2e-dev/desktop': patch
'e2e': patch
---

Expose `app.menu.items()` and `app.menu.click(path, options?)` on `@e2e-dev/desktop` to read and invoke macOS app menu bar items with the menus closed and without moving the pointer, and advertise engine-added `app` members in `e2e mcp` `run_code`.
