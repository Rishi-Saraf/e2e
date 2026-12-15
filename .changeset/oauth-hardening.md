---
'e2e': patch
---

Harden `e2e login` and OAuth token refresh (strip terminal escapes from provider messages, reject token redirects, keep unsaved refreshed tokens in memory, and restrict `opencodeConsole()` to `https://opencode.ai`).
