---
name: ship-pr
description: Take finished work in e2e-inc/e2e all the way to a PR ready for a human to merge - checks, real user-level verification, fresh-context architectural and bug review, opening the PR, and automatically babysitting until CI is green and e2e-oss-bot applies Ready for Human Review. Use whenever work is ready to ship or open as a PR.
metadata:
  internal: true
---

# Ship a PR

Deliver work end-to-end so the PR is fast to merge. Finish line: verified against built packages, reviewed fresh, opened ready, green in CI, all threads handled, and `e2e-oss-bot` has applied `Ready for Human Review`. Never stop after opening the PR to ask whether to babysit - start babysitting automatically.

## 1. Checks and verification

- Run `pnpm check` and targeted unit tests for touched packages (skip full-repo `pnpm test` and benchmark suites CI already runs).
- Rebuild (`pnpm build`) and verify the real behavior a user actually sees against built `dist/` (both happy and failure paths), not just mocked unit tests. Capture visual/CLI or `pnpm bench:ab` evidence only when [writing-pr](../writing-pr/SKILL.md) calls for it.
- Check contracts `pnpm check` cannot infer: changeset for user-visible `packages/*` changes ([writing-changesets](../writing-changesets/SKILL.md)), public `.d.ts` / `sdk-types.ts` / wire schema parity, `.github/filters.yml` for new build/benchmark inputs, and English `docs/` only for user-facing behavior or API changes ([authoring-docs](../authoring-docs/SKILL.md)).

## 2. Fresh-context review

Spawn independent reviewers with no conversation history using [references/review-prompt.md](references/review-prompt.md) (fill in `<base>`):
- If the environment can delegate to both OpenAI's and Anthropic's best available models, spawn **two** reviewers (one on each) and reconcile their findings.
- Otherwise spawn **one** reviewer (or re-read the diff cold against the prompt yourself if subagents are unavailable, and note that in the handoff).

Fix real user-hittable bugs and architectural complexity; reject academic edge cases, pre-existing issues, and out-of-scope asks. Re-verify after behavioral fixes.

## 3. Open and babysit (automatic)

- Branch off current `origin/main` with Conventional Commits, open ready (not draft), and write title/body per [writing-pr](../writing-pr/SKILL.md). For stacks, open layers bottom-up.
- **Immediately run [babysit](../babysit/SKILL.md)** without asking. Stay on it until CI is green, every thread is handled, and `e2e-oss-bot` has applied `Ready for Human Review` (never add `Ready for Human Review` yourself). Update the PR body in place after pushes that change behavior, API, or scope.

## Handoff

Only hand back once `Ready for Human Review` is on (or a thread genuinely needs a human decision). Keep it brief:
- PR URL and label state
- Findings fixed vs dismissed
- Anything still needing the human (escalated questions, unverifiable parts)
