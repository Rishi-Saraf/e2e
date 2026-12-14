---
"@e2e-dev/core": patch
"e2e": patch
"@e2e-dev/acp": patch
---

Mask registered secrets as `<secret:name>` in tool descriptions, schema `description`/`title`/`$comment` fields, and `agent.extract` schemas before sending them to models or ACP agents.

See [Where redaction stops](https://e2e.com/docs/reference/security#where-redaction-stops).
