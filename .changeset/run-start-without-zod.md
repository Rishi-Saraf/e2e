---
'e2e': patch
---

Start `e2e run` with less CPU by loading zod and the step socket's message schemas only at a run's first `screen.pause()` or held step.
