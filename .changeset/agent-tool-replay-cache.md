---
"e2e": patch
"@e2e-dev/core": patch
"@e2e-dev/acp": patch
---

Re-run read-only project tools during cached `agent.act` replay instead of skipping them, handing off to the agent (or failing with `REPLAY_MISSING` under `--strict-cache`) when outputs change.

Also redacts numeric tool outputs matching configured secrets and replays per-call read-only tools in custom/ACP executors. Clear and re-record existing entries (`npx e2e cache clear`) to enable tool replay on them. See [Cached runs](https://e2e.com/docs/tools#cached-runs).
