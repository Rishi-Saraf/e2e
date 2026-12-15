---
'@e2e-dev/core': patch
---

Fix streamed output redaction leaking secrets that start with `>` right after an existing `<secret:name>` marker or use special characters in secret names.
