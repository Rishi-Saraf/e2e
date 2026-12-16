---
'e2e': patch
---

Allow `e2e mcp`'s `open_session({ engine, app })` to open an ad-hoc session even when an `e2e.config.ts` exists in the working directory, and allow ad-hoc `engine` sessions to coexist with project config sessions.

Combining `engine` with `config`, `target`, or `test` continues to fail with `INVALID_ARGUMENT`.
