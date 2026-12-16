---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
---

Reduce test-authoring overhead in ad-hoc `e2e mcp` sessions, add an `activate` session tool, and format engine option hints as `open_session` JSON.

- Ad-hoc `open_session { engine }` sessions now return a concise opening summary and skip per-action test-line locator probes by default (pass `testLines: true` to opt in).
- Add a single-action `activate` session tool on engines with addressable windows to bring the active window and its app to the front without closing the session; the desktop background menu-shortcut error now mentions activating the window.
- Translate engine factory option hints (such as `desktop({ attach: true })`) in ad-hoc MCP session errors into valid `open_session` JSON.
