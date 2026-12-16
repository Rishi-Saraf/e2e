---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Reserve `activate` as a built-in `e2e mcp` session tool name so custom project tools named `activate` under `agents.<name>.tools` now fail config validation with `INVALID_CONFIG`.

#### Migration

Rename any project tool named `activate` in `e2e.config.ts`:

```diff
  agents: {
-   default: { model, tools: { activate } },
+   default: { model, tools: { activateAccount: activate } },
  },
```
