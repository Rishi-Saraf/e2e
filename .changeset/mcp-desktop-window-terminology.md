---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'e2e': patch
---

Use `window` instead of browser `tab` wording in agent, session, and MCP output on desktop and Electron targets, and stop listing attached modal sheets or dialogs already inlined in their parent window tree as separate screens in `context.screens()` and `observe()` on `@e2e-dev/desktop`.
