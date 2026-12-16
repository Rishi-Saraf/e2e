---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
---

Add lean ad-hoc `e2e mcp` sessions, an `activate` session tool, and `open_session` JSON option hints.

- Ad-hoc `open_session { engine }` sessions default to `testLines: false`, returning a shorter opening summary and skipping per-action test-line locator probes. Pass `testLines: true` to record test lines and expose `locate` and `test_lines`:
  `open_session { engine: "@e2e-dev/desktop", app: { bundleId: "com.apple.TextEdit" }, testLines: true }`.
- Add the `activate` session tool on engines with addressable windows (`@e2e-dev/desktop`, `@e2e-dev/web`, and `@e2e-dev/electron`) and `EngineScreens.focus({ id, foreground: true })` to bring the active window and its app to the front without closing the session.
- Translate engine factory option hints (such as `desktop({ attach: true })` and `desktop({ maxDepth })`) in ad-hoc MCP session error messages into valid `open_session` JSON.

See [MCP server reference](https://e2e.com/docs/reference/mcp#activate).
