---
'@e2e-dev/core': patch
'e2e': patch
---

Fix error-code and `e2e mcp` tool lookups treating inherited `Object.prototype` names (`constructor`, `toString`, `__proto__`) as built-in names.
