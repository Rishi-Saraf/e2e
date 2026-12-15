---
"e2e": patch
"@e2e-dev/html-reporter": patch
---

Add machine-overload warnings (CPU, memory, event loop delay, container throttling) to terminal, markdown, and HTML reports, recorded as `run.systemLoad` in `report.json`.
