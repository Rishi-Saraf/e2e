---
'@e2e-dev/core': patch
'e2e': patch
---

Fold hidden nodes and long sibling runs in large `e2e mcp` screen observations to keep output concise (folded nodes remain usable by id and in `run_code`; `agent.act` is unaffected).
