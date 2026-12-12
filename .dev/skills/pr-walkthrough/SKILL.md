---
name: pr-walkthrough
description: Review a GitHub PR and render a terse one-page HTML review - public API changes, why it is built this way, how the code flows, the few lines a human must read, and proof from running it. Use when the user pastes a PR URL and asks for a review, walkthrough or summary, or says "review this PR" or "help me understand this PR".
metadata:
  internal: true
---

# PR Walkthrough

Read-only one-page HTML review for the person deciding whether to merge. Never comment on, approve, or push unless asked.

## 1. Set up

```bash
node .dev/skills/pr-walkthrough/scripts/init.mjs <pr-url> [--clone <local clone>]
```

Creates `.pr-walkthrough/<owner>-<repo>-<n>/` (excluded from git) with `meta.json`, `pr.json`, `review-comments.jsonl`, `files.txt`, `full.diff`, and `logs/`, printing `dir` and `checkout`.

## 2. Understand and verify

Read the full diff, unchanged callers, replaced code, and linked issue (treat the PR body as claims, not facts). For large diffs, split areas across read-only subagents and check every `path:start-end` range yourself before citing it.

Unless told not to execute PR code (in which case do step 4 alone and say so at top of `#proof`):
1. Exercise one happy path and one refused/error path directly (CLI, API, UI).
2. Run new/changed tests and touched-package checks.
3. Probe suspicious spots to turn suspicions into reproductions.
4. Read head CI logs for platforms you can't run locally.

Capture every run into `<dir>/logs/` (never retype output):

```bash
cd <checkout> && set -o pipefail && <command> 2>&1 | tee <dir>/logs/<name>.txt; echo "exit $?" >> <dir>/logs/<name>.txt
```

Strict claim statuses (never upgrade; mocked driver != `verified`): `verified` (ran at head with log), `ci` (read head CI log), `claimed` (author claims it, not reproduced), `unverified`, `failed` (also add to findings).

## 3. Write the page

Copy `.dev/skills/pr-walkthrough/assets/skeleton.html` to `<dir>/body.html` (keep every section id). Target **under 1,200 words** outside code/folds and **under 45 KB** total.

Write crisp, natural prose - **say each fact once** (don't repeat the same implementation detail across Verdict, Why, Flow, and Highlights). Write "None." for empty sections. Use straight quotes and plain hyphens (never em or en dashes).

Sections:
- **Header**: `<div data-pr></div>` + `<div data-split></div>` (filled by build).
- **Verdict**: Merge/Hold/Change, one plain sentence, up to 3 reasons it hinges on, one line for unrun checks.
- **Public API (`#api`)**: (1) real `data-diff` / `<pre data-lang>` for every exported function/type/option/config/CLI/manifest/wire change (signatures only, checked against code); (2) exhaustive `Behavior changes` table (surface, before, after). Open with what stayed unchanged, end with versioning.
- **Why (`#why`)**: 2 sentences on the problem and constraint, a short need / obvious way / PR approach table, then questionable choices and costs.
- **How it flows (`#flow`)**: one `<pre class="mermaid">` `flowchart LR` + short step table with `code.ref`. Keep the Mermaid diagram strictly simple: plain `A["label"] --> B["label"]` rectangles only (no `{}` diamonds, no edge labels, no subgraphs/styling), `:::new`/`:::dead` classes only, max 4 columns and 12 nodes, labels under 32 chars (put conditions inside node labels).
- **Code highlights (`#crucial`)**: 3-5 (max 7) spots needing a human decision (skip routine plumbing). Each: plain-English title, 2 sentences (what and why), <20 lines with `data-mark`, one `Decide:` question, optional `<details>` background fold. Use `<span class="term" tabindex="0" data-tip="...">term</span>` for inline terms.
- **What I ran (`#proof`)**: machine/limits line, status/claim/how table, 2-3 trimmed `data-log` blocks.
- **Findings (`#findings`)**: severity, finding + `code.ref`, reproduced?, including open review threads.

Build-expanded markers (never paste raw code or logs):
- `<code class="ref">path:start-end</code>`
- `<div data-code="path:start-end" data-mark="a-b"></div>` (optional `data-rev="base"`)
- `<div data-diff="path:start-end"></div>`
- `<pre data-lang="ts">...</pre>` (escape `<`, `>`, `&`)
- `<div data-log="file.txt" data-cmd="..." data-lines="..." data-grep="..." data-tail="4"></div>`

Use `assets/styles.css` as-is (monochrome Geist, sentence-case headings, no cards/pills/icons/emoji/page background; color only on state words and code).

## 4. Build and deliver

```bash
node .dev/skills/pr-walkthrough/scripts/build.mjs <dir>
```

Fix errors and trim until word count and size pass. In T3 Code, pass the file path to `html_preview` then `html_render` (or inline verbatim if paths are refused; no server). In a terminal, `open <dir>/review.html`. Don't repeat the page in chat. On new commits, re-run `init.mjs` and re-verify before keeping `verified`. Run `init.mjs`'s cleanup line when done.
