# Review triage

Judge every finding by materiality, not bot severity labels (bots routinely mark real security bugs as Minor and style nits as P2).

## Decide: fix, dismiss, or escalate

1. Read the flagged code and its callers at `HEAD` first (findings often go stale).
2. **Fix** only defects this PR introduced or worsened that cause wrong user-visible behavior, a security break, a contract break, a race, or data loss. Add a regression test when warranted, reply with the commit, and resolve.
   - If a reviewer flags an **Out of scope** hunk this PR added, revert it (file a follow-up if it fixed a real bug) or explain why this PR needs it, then resolve.
3. **Dismiss** (reply concisely with the reason, then resolve):
   - **Pre-existing** (`git blame` / `git log -L`): file a follow-up issue, link it, and resolve. For pre-existing security bugs, follow `SECURITY.md` privately and escalate instead of filing a public issue.
   - **Wording tweaks, exotic edge-case hardening, or low-value test asks** (no realistic regression missed by TS/lint/tests).
   - **Misread library behavior** (cite library source/docs), **already guaranteed** (cite the type/schema/contract), or **intentional tradeoff / rule conflict** (cite the PR body, commit, `SECURITY.md`, or `AGENTS.md`).
4. **Escalate** (reply, leave unresolved, and hand off - never dismiss unilaterally):
   - Human/teammate redesigns, direction questions, or large out-of-scope asks (fix clear in-scope blockers, leave design calls for the PR owner).
   - Disputes touching security invariants (`SECURITY.md`), public contracts (`dist/*.d.ts`, `sdk-types.ts`, `e2e/engine`), wire schemas, peer ranges/release config, or CI gating (`.github/filters.yml`, required checks).

## Recurring bug patterns here

Checked during `ship-pr` self-review:
1. **Deadlines**: short remaining budget skips valid work, or expired deadline accepts an empty/transitional screen.
2. **Mislabeled error codes**: store outage reported as stale replay, swipe timeout as `LOCATOR_NOT_FOUND`, operation timeout as `STEP_TIMEOUT`.
3. **Secret leaks**: unredacted paths into artifacts, downloads, sessions, reports, or model input.
4. **Replay cache keys**: missing inputs (launch args, permissions, `unique()`, URL encoding) or unrelated failures evicting valid entries.
5. **Untrusted page JS**: in-page code trusting overridable `JSON.stringify`, prototypes, or cross-frame `instanceof`.
6. **Visibility drift**: hidden nodes, frames, or options leaking into observations or filtered inconsistently across queries.
7. **String edge cases**: substring vs exact match (`Row 12` vs `Row 120`), whitespace-only values, Unicode slicing, BOMs, filename byte limits.
8. **Reruns and repeats**: `--last-failed`, `--repeat-each`, or retries losing evidence, or folded report disagreeing with GitHub comment.
9. **Wire schema drift**: code accepts what schema rejects, or vice versa.
10. **Process lifecycle**: signals, timeouts, or cleanup leaving orphan processes, handlers, or broken terminal state.
11. **Platform leaks**: macOS tools in Android paths; POSIX paths or symlinks on Windows.
12. **CI filter drift**: new build inputs or benchmark deps missing from `.github/filters.yml`.
13. **Engine isolation**: core naming engine nouns (`Web`, `browser`, `page`, `route`, `playwright`) outside `init` presets.
14. **Over-broad renames**: scripted renames mutating third-party APIs (e.g. Playwright `page.getByRole` in migration docs).
15. **Negative-only security tests**: assert the expected redacted output exists before asserting the secret is absent.

When a pattern gets caught twice, encode it in types, lint, or tests, then delete the line here.
