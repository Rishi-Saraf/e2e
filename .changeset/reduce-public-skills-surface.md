---
'e2e': minor
---

**Breaking:** Slim the public skills surface down to two single-file skills: `e2e` (rules, canonical example, and a pointer table into `node_modules/e2e/docs/`) and `create-verification-skill` (`disable-model-invocation: true`). Remove the `e2e guide` CLI command, the `e2e://guide/{topic}` MCP resource template (`UNKNOWN_TOPIC`), `skills/e2e/references/*.md`, `create-verification-skill/references/`, `migrate-to-e2e`, and `desktop-computer-use`; `e2e init` and `e2e upgrade` remove retired reference files from existing project copies.

#### Migration

Read the skill directly from `.agents/skills/e2e/SKILL.md` (installed by `e2e init` or `npx skills add e2e-inc/e2e`), `node_modules/e2e/skills/e2e/SKILL.md`, or the `e2e://guide` MCP resource, and read full docs from `node_modules/e2e/docs/`.
