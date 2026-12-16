---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'e2e': patch
---

Use `window` instead of browser `tab` wording in agent and MCP screen updates on desktop and Electron targets, and stop counting attached modal sheets or dialogs already inlined in their parent window tree as unseen second windows on `@e2e-dev/desktop`.
