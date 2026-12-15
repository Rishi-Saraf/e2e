---
'@e2e-dev/web': patch
---

Retry `screen.webMcp.listTools()` when the page navigates during a listing. This also applies to the listing before `screen.webMcp.callTool()`. If the step times out, it fails with `ACTION_FAILED`. A call already in progress still fails with `ACTION_FAILED` because the tool may have run.
