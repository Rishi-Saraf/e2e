---
'@e2e-dev/web': patch
---

`context.webmcp.tools()` and `context.webmcp.callTool()` no longer fail with `ENGINE_FAILURE` when the page loads another document on its own while they list the page's tools, such as after a tool that answers and then reloads the page to set a cookie. A listing cut off this way, which `callTool` runs before it calls a tool, is read again once the new document has loaded, within the step's time, and fails with `ACTION_FAILED` when that time runs out first. A call that is already running when the page navigates still fails with `ACTION_FAILED`, since the tool may have run.
