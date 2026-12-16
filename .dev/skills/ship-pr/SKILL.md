---
name: ship-pr
description: Take finished work in e2e-inc/e2e to a PR a human can review without fighting CI or bots - checks, verification against the built packages, a fresh-context self-review, the PR itself, then babysitting to the Ready for Human Review label. Use whenever you are asked to open, create, ship, or submit a PR, or when implementation is done and the next step is review.
metadata:
  internal: true
---

# Ship a PR

The finish line is a PR labeled `Ready for Human Review`: verified against built packages, reviewed fresh, green, and every thread handled. Run each step; if something cannot run, say so plainly in the handoff.

## 1. Checks

If you edited docs or skills, follow [authoring-docs](../authoring-docs/SKILL.md) before checking. Then build **once** and run targeted tests:

```bash
pnpm check                                     # builds dist + lint, dead code, typecheck, error codes, peer ranges, changesets, examples, plugins, docs
pnpm --filter <touched-pkg> run test:unit      # or vitest run <file>; packages/core changes also run packages/e2e
```

Skip full-repo `pnpm test`, `pnpm test:testbed`, and `pnpm test:web-benchmark` locally (they rebuild and CI runs the full matrix).

Double-check what `pnpm check` can't see:
- Changeset for user-visible `packages/*` changes ([writing-changesets](../writing-changesets/SKILL.md)).
- English docs updated for user-facing API or behavior changes (vendor SVG logo + overview card for new integration/CI/migration pages). Skip docs for bug fixes that just make expected behavior work or only affect implementation details ([authoring-docs](../authoring-docs/SKILL.md#where-a-fact-goes)). Edit `skills/e2e/` only when an existing rule, command, example, or doc-table route changed, and run `pnpm plugins:sync` after any `skills/` edit.
- Public API diffs checked in emitted `.d.ts` + `packages/e2e/tests/types/sdk-types.ts`; wire changes update schema + valid/invalid fixtures + producer.
- New build inputs or benchmark deps added to `.github/filters.yml`.

## 2. Verify against built `dist/`

Pick the smallest real check that proves the behavior a user sees - don't run an exhaustive checklist of unrelated suites. Rebuild after every edit (`pnpm build`); stale `dist/` is the #1 false result.

- Run the built CLI directly from the app directory (`pnpm run <script> -- --flag` forwards `--` as a file arg):
  - Runner / CLI / locator / config / reporters: `cd apps/testbed && node node_modules/e2e/dist/cli/bin.js run tests/<file>.e2e.ts`
  - `@e2e-dev/web` or agent changes: relevant `apps/web-benchmark` test (build the Next app once if scenarios changed; committed recordings replay read-only under `CI=1`; inspect `--ai-trace` with the OTLP queries in `docs/reference/cli.mdx`).
  - `e2e mcp`: drive `.mcp.json` on the testbed (restart the MCP server after rebuilding `dist/`).
  - `e2e init` or packaging: verify `init` with packed tarballs in a scratch project under `/tmp`.
  - Exercise the failure path too, read actual CLI output and artifacts (`.e2e/report.json`, `trace.md`), and `grep -r` secrets under `.e2e/` for secret changes. On `APP_ALREADY_RUNNING`, wait or ask - never kill another process.
- Capture only the evidence [writing-pr](../writing-pr/SKILL.md) calls for: main-vs-branch comparison for fixes (temporary worktree `/tmp/e2e-main` if already edited; remove when done), `pnpm bench:ab` for perf claims or runner/agent/engine changes, `pnpm record:terminal` for terminal output/UI changes, `--video` for on-screen engine/locator/agent behavior.

## 3. Fresh-context self-review

Spawn **one** reviewer with no conversation history using [references/review-prompt.md](references/review-prompt.md) (fill in `<base>`). Check each finding against the code: fix real in-scope defects, reject pre-existing or out-of-scope asks, re-run targeted tests (skip for docs/comment edits), and re-verify step 2 if observed behavior changed.

If you can't spawn a subagent, re-read the diff cold against the prompt yourself and say so in the handoff.

## 4. Commit and open

- Branch off current `origin/main`; use Conventional Commits.
- Write title and body per [writing-pr](../writing-pr/SKILL.md) (<=120 visible words, Linear ticket id for team PRs, [unslop](../../../.claude/skills/unslop/SKILL.md)).
- Open ready, not draft: `gh pr create --base <base> --title ... --body-file <file> --attach <media>` (`gh` 2.99+; use `main`, or the lower branch for a stacked PR). Open all stack layers bottom-up before babysitting.

## 5. Babysit

Run [babysit](../babysit/SKILL.md) until `Ready for Human Review` is on (from a fork, comment `/ready`). After any later push, babysit again to restore the label, and update the PR body in place per [writing-pr](../writing-pr/SKILL.md#after-pushing-to-an-open-pr) if behavior, API, or scope changed.

## Handoff

Keep the handoff brief and direct (don't repeat the PR body):
- PR URL and label state
- Review findings fixed vs dismissed
- Anything needing the human: escalated threads, unverified parts, declined scope, or open questions (questions belong here, never in the PR body)
