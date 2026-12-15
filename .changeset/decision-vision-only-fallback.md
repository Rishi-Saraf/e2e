---
'@e2e-dev/decision': patch
---

Fix `agent.assert(..., { vision: 'only' })` on the decision executor judging the semantic tree when pixels were withheld. It now fails with `POLICY_DENIED`, as the built-in agent does, and no longer sends the page location with the screenshot.
