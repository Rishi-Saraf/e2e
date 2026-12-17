---
'e2e': patch
---

Fix duplicate worker fixture setup when a Node.js `resolve` hook appends a parameter to an import like `./db.ts#primary`. On reload, the URL fragment can include a runner tag.
