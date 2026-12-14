---
'@e2e-dev/core': patch
'e2e': patch
---

Redact recorded text again after stripping terminal controls. A value the app shows with an ANSI escape through its middle used to have the escape removed after redaction had already run, which joined the halves back into the whole value: it reached `report.json`, the markdown, JUnit, the trace, and the CLI's error line as text. The order now lives in one helper, `recordedText`, used by an error's message, stack, and details, a runtime skip reason, a static skip reason, an expected-failure reason, and the error line the CLI prints.
